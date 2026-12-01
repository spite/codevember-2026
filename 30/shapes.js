// Seeded SDF sculptures, sampled into a grid with ash particle origins. Runs in volumeWorker.js, so no imports.

const SHAPE_NAMES = ["gyroid", "knot", "arch", "vessel", "toroid", "coral", "crystal", "suzanne"];

// Blender's Suzanne as a baked 96³ half-float SDF over ±1.12 (assets/suzanne-sdf-96.bin, x fastest), loaded on first use.
const SUZ_N = 96;
const SUZ_EXTENT = 1.12;
const SUZ_CELL = (2 * SUZ_EXTENT) / SUZ_N;
let suzanneGrid = null;
function halfToFloat(u) {
  const sg = u & 0x8000 ? -1 : 1, e = (u >> 10) & 31, m = u & 1023;
  if (e === 0) return sg * m * 5.960464477539063e-8;
  if (e === 31) return sg * 1e3;
  return sg * (1 + m / 1024) * 2 ** (e - 15);
}
function loadSuzanne() {
  if (suzanneGrid) return suzanneGrid;
  const xhr = new XMLHttpRequest();
  xhr.open("GET", new URL("../assets/suzanne-sdf-96.bin", import.meta.url), false);
  xhr.overrideMimeType("text/plain; charset=x-user-defined");
  xhr.send();
  if (xhr.status !== 200 && xhr.status !== 0) throw new Error(`suzanne-sdf-96.bin: ${xhr.status}`);
  const t = xhr.responseText;
  suzanneGrid = new Float32Array(SUZ_N ** 3);
  for (let i = 0; i < suzanneGrid.length; i++) suzanneGrid[i] = halfToFloat((t.charCodeAt(2 * i) & 255) | ((t.charCodeAt(2 * i + 1) & 255) << 8));
  return suzanneGrid;
}
function sampleSuzanne(g, x, y, z) {
  const fx = (x + SUZ_EXTENT) / SUZ_CELL - 0.5, fy = (y + SUZ_EXTENT) / SUZ_CELL - 0.5, fz = (z + SUZ_EXTENT) / SUZ_CELL - 0.5;
  const cx = Math.min(Math.max(fx, 0), SUZ_N - 1.001), cy = Math.min(Math.max(fy, 0), SUZ_N - 1.001), cz = Math.min(Math.max(fz, 0), SUZ_N - 1.001);
  const ix = cx | 0, iy = cy | 0, iz = cz | 0;
  const tx = cx - ix, ty = cy - iy, tz = cz - iz;
  const o = ix + SUZ_N * (iy + SUZ_N * iz), N = SUZ_N, NN = SUZ_N * SUZ_N;
  const a = g[o] + (g[o + 1] - g[o]) * tx;
  const b = g[o + N] + (g[o + N + 1] - g[o + N]) * tx;
  const c = g[o + NN] + (g[o + NN + 1] - g[o + NN]) * tx;
  const d = g[o + NN + N] + (g[o + NN + N + 1] - g[o + NN + N]) * tx;
  const ab = a + (b - a) * ty, cd = c + (d - c) * ty;
  // Outside the grid, add the distance to it so the field keeps growing.
  const out = Math.hypot(fx - cx, fy - cy, fz - cz) * SUZ_CELL;
  return ab + (cd - ab) * tz + out;
}

function smin(a, b, k) {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}
function smax(a, b, k) {
  return -smin(-a, -b, k);
}
function sdBox(x, y, z, bx, by, bz, r = 0) {
  const qx = Math.abs(x) - bx;
  const qy = Math.abs(y) - by;
  const qz = Math.abs(z) - bz;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  const oz = Math.max(qz, 0);
  return Math.hypot(ox, oy, oz) + Math.min(Math.max(qx, Math.max(qy, qz)), 0) - r;
}
function sdBox2(u, v, bu, bv, r = 0) {
  const qu = Math.abs(u) - bu + r;
  const qv = Math.abs(v) - bv + r;
  return Math.hypot(Math.max(qu, 0), Math.max(qv, 0)) + Math.min(Math.max(qu, qv), 0) - r;
}
function sdRoundCone(x, y, z, a, b, ra, rb) {
  const pax = x - a[0], pay = y - a[1], paz = z - a[2];
  const bax = b[0] - a[0], bay = b[1] - a[1], baz = b[2] - a[2];
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay + paz * baz) / (bax * bax + bay * bay + baz * baz + 1e-8)));
  return Math.hypot(pax - bax * h, pay - bay * h, paz - baz * h) - (ra + (rb - ra) * h);
}
// Cheap smooth 3D noise in -1..1 from three skewed sine products.
function sinNoise(x, y, z) {
  return (
    Math.sin(x * 1.7 + Math.sin(z * 1.3) * 1.1) * Math.cos(y * 1.9 + 0.7) * 0.5 +
    Math.sin(y * 2.3 + Math.cos(x * 1.1) * 0.9) * Math.cos(z * 2.1 + 1.3) * 0.3 +
    Math.sin(z * 3.7 + x * 1.9) * Math.cos(x * 3.1 - y * 2.7) * 0.2
  );
}

function makeShapeSDF(name, seedRng) {
  const twistVar = 0.85 + seedRng() * 0.35;
  const phase = seedRng() * Math.PI * 2;
  const freqVar = 0.9 + seedRng() * 0.25;

  if (name === "suzanne") {
    // Tilted back -0.37 about x (the grid has her nose down), scaled up to the other pieces' size.
    const g = loadSuzanne();
    const S = 1.18, c = Math.cos(-0.37), sn = Math.sin(-0.37);
    return (x, y, z) => {
      const px = x / S, py = y / S, pz = z / S;
      return sampleSuzanne(g, px, py * c + pz * sn, -py * sn + pz * c) * S;
    };
  }

  if (name === "gyroid") {
    // Gyroid sheet cut by an ovoid: a perforated shell of saddle walls around open labyrinth channels.
    const scale = 4.3 * (0.95 + (freqVar - 0.9) * 0.4);
    const half = 0.66;
    return (x, y, z) => {
      const sx = x * scale + phase;
      const sy = y * scale + phase * 0.5;
      const sz = z * scale;
      const g = Math.sin(sx) * Math.cos(sy) + Math.sin(sy) * Math.cos(sz) + Math.sin(sz) * Math.cos(sx);
      const sheet = (Math.abs(g) - half) / (scale * 1.3);
      const shell = Math.hypot(x, y * 0.9, z) - 1.05;
      return smax(sheet, shell, 0.12);
    };
  }

  if (name === "knot") {
    // Trefoil whose tube swells on the outer lobes and slims through the inner crossings.
    const segs = 72;
    const zAmp = 0.5 * (0.9 + (twistVar - 0.85) * 0.4);
    const pts = [];
    for (let i = 0; i < segs; i++) {
      const t = (i / segs) * Math.PI * 2;
      pts.push([
        (Math.sin(t) + 2 * Math.sin(2 * t)) * 0.36,
        (Math.cos(t) - 2 * Math.cos(2 * t)) * 0.36,
        -Math.sin(3 * t) * zAmp,
        0.165 + 0.105 * (0.5 - 0.5 * Math.cos(3 * t)),
      ]);
    }
    // Per segment: start, axis, 1/|axis|^2, start and end radius, midpoint and bounding radius.
    const S = 13;
    const caps = new Float64Array(segs * S);
    for (let i = 0; i < segs; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % segs];
      const bx = b[0] - a[0], by = b[1] - a[1], bz = b[2] - a[2];
      const l2 = bx * bx + by * by + bz * bz;
      const rMax = Math.max(a[3], b[3]);
      caps.set([a[0], a[1], a[2], bx, by, bz, 1 / l2, a[3], b[3], a[0] + bx * 0.5, a[1] + by * 0.5, a[2] + bz * 0.5, Math.sqrt(l2) * 0.5 + rMax], i * S);
    }
    let last = 0;
    return (x, y, z) => {
      let d = 1e9;
      let best = last;
      // Grid walks are coherent: start from the last nearest segment and skip those whose bounding sphere is farther.
      for (let k = 0; k < segs; k++) {
        const i = (last + k) % segs;
        const o = i * S;
        const mx = x - caps[o + 9], my = y - caps[o + 10], mz = z - caps[o + 11];
        const lim = d + caps[o + 12];
        if (mx * mx + my * my + mz * mz > lim * lim) continue;
        const px = x - caps[o], py = y - caps[o + 1], pz = z - caps[o + 2];
        const bx = caps[o + 3], by = caps[o + 4], bz = caps[o + 5];
        let h = (px * bx + py * by + pz * bz) * caps[o + 6];
        h = h < 0 ? 0 : h > 1 ? 1 : h;
        const qx = px - bx * h, qy = py - by * h, qz = pz - bz * h;
        const cd = Math.sqrt(qx * qx + qy * qy + qz * qz) - (caps[o + 7] + (caps[o + 8] - caps[o + 7]) * h);
        if (cd < d) {
          d = cd;
          best = i;
        }
      }
      last = best;
      return d;
    };
  }

  if (name === "arch") {
    // Groin-vaulted pavilion: two crossing vaults cut through a block on a plinth, a cornice and an oculus over the crossing.
    const pointed = seedRng() < 0.65;
    const R = 0.36 + seedRng() * 0.05;
    const c = pointed ? 0.16 : 0;
    const rho = R + c;
    const spring = -0.08 + (seedRng() - 0.5) * 0.08;
    const vc = (-0.8 - spring) * 0.5;
    const vault = (u, v) => {
      const top = Math.max(Math.hypot(u - c, v) - rho, Math.hypot(u + c, v) - rho);
      return Math.min(top, sdBox2(u, v - vc, R, 0.01 - vc));
    };
    return (x, y, z) => {
      let d = sdBox(x, y + 0.05, z, 0.6, 0.77, 0.6, 0.035);
      const cornice = sdBox(x, y - 0.66, z, 0.67, 0.045, 0.67, 0.02);
      const cap = sdBox(x, y - 0.8, z, 0.5, 0.1, 0.5, 0.03);
      d = Math.min(Math.max(d, y - 0.7), cornice, cap);
      const plinth = sdBox(x, y + 0.9, z, 0.72, 0.1, 0.72, 0.025);
      d = Math.min(d, plinth);
      const cut = Math.min(vault(x, y - spring), vault(z, y - spring));
      d = smax(d, -cut, 0.06);
      const oculus = Math.hypot(x, z) - 0.15;
      return smax(d, -Math.max(oculus, -(y - spring)), 0.02);
    };
  }

  if (name === "vessel") {
    const ribs = 10 + Math.floor(seedRng() * 6) * 2;
    return (x, y, z) => {
      const r = Math.hypot(x, z);
      const ang = Math.atan2(z, x);
      const yn = Math.max(-1, Math.min(1, y / 1.12));
      // Amphora profile radius(y).
      const belly = 0.44 + 0.36 * Math.sin((yn + 0.55) * 2.15) - 0.16 * Math.pow(yn - 0.55, 2);
      const lip = 0.09 * Math.exp(-Math.pow((yn - 0.96) * 9, 2));
      const base = 0.12 * Math.exp(-Math.pow((yn + 0.96) * 8, 2));
      const flute = Math.cos(ang * ribs + yn * 1.4) * 0.024 * Math.max(0, 1 - Math.abs(yn) * 1.05);
      const outerR = Math.max(0.22, belly + lip + base + flute);
      const dOuter = Math.max(r - outerR, Math.abs(y) - 1.12);
      // Thick walls, so erosion never pinches a thin sheet.
      const dInner = Math.max(r - Math.max(0.08, outerR - 0.28), -(y + 0.82));
      return smax(dOuter, -dInner, 0.04);
    };
  }

  if (name === "toroid") {
    // Endless ribbon on a saddle: a thick band that turns over as it goes round, swelling and thinning.
    const halfTurns = seedRng() < 0.7 ? 1 : 3;
    const swell = seedRng() * Math.PI * 2;
    return (x, y, z) => {
      const c = 0.8, s = 0.6;
      const ty = y * c - z * s;
      const theta = Math.atan2(ty, x);
      const tz = y * s + z * c - 0.2 * Math.cos(2 * theta + phase);
      const qx = Math.hypot(x, ty) - 0.76;
      const a = theta * halfTurns * 0.5 + phase;
      const ca = Math.cos(a), sa = Math.sin(a);
      const u = qx * ca + tz * sa;
      const v = -qx * sa + tz * ca;
      const w = 0.37 + 0.07 * Math.cos(theta + swell);
      return sdBox2(u, v, w, 0.125, 0.1) * 0.8;
    };
  }

  if (name === "coral") {
    // Branching coral: a short trunk forking three ways, then in pairs, out to blunt rounded tips.
    const RADII = [0.23, 0.185, 0.155, 0.132, 0.118];
    const LENS = [0.34, 0.44, 0.38, 0.32, 0.26];
    const cones = [];
    const grow = (p, dir, level) => {
      const len = LENS[level] * (0.88 + seedRng() * 0.24);
      const end = [p[0] + dir[0] * len, p[1] + dir[1] * len, p[2] + dir[2] * len];
      const r0 = RADII[level];
      const r1 = level === RADII.length - 1 ? r0 * 0.95 : RADII[level + 1];
      cones.push([p, end, r0, r1, Math.hypot(len, 0) * 0.5 + r0]);
      if (level === RADII.length - 1) return;
      const n = level === 0 ? 3 : 2;
      const ax = Math.abs(dir[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      let e1 = [dir[1] * ax[2] - dir[2] * ax[1], dir[2] * ax[0] - dir[0] * ax[2], dir[0] * ax[1] - dir[1] * ax[0]];
      const l1 = Math.hypot(...e1);
      e1 = e1.map((v) => v / l1);
      const e2 = [dir[1] * e1[2] - dir[2] * e1[1], dir[2] * e1[0] - dir[0] * e1[2], dir[0] * e1[1] - dir[1] * e1[0]];
      const az0 = seedRng() * Math.PI * 2;
      for (let k = 0; k < n; k++) {
        const az = az0 + (k / n) * Math.PI * 2 + (seedRng() - 0.5) * 0.5;
        const tilt = (level === 0 ? 0.85 : 0.5) + (seedRng() - 0.5) * 0.2;
        const ct = Math.cos(tilt), st = Math.sin(tilt);
        let nd = [0, 1, 2].map((j) => dir[j] * ct + (e1[j] * Math.cos(az) + e2[j] * Math.sin(az)) * st);
        // Lean up a little, as coral grows toward the light.
        nd[1] += 0.18;
        const nl = Math.hypot(...nd);
        grow(end, nd.map((v) => v / nl), level + 1);
      }
    };
    grow([0, -1.0, 0], [0, 1, 0], 0);
    for (const cn of cones) cn.push([0, 1, 2].map((j) => (cn[0][j] + cn[1][j]) * 0.5));
    return (x, y, z) => {
      let d = 1e9;
      for (let i = 0; i < cones.length; i++) {
        const cn = cones[i];
        const m = cn[5];
        const lim = d + cn[4] + 0.1;
        if ((x - m[0]) ** 2 + (y - m[1]) ** 2 + (z - m[2]) ** 2 > lim * lim) continue;
        const cd = sdRoundCone(x, y, z, cn[0], cn[1], cn[2], cn[3]);
        d = smin(d, cd, 0.06);
      }
      // Shallow ridges along the branches, like the corallites of a real colony.
      return d + Math.sin(x * 14 + y * 3) * Math.sin(z * 14 - y * 2) * 0.01;
    };
  }

  // "crystal": quartz points with hexagonal terminations growing from a rough matrix rock.
  const count = 5 + Math.floor(seedRng() * 3);
  const spires = [];
  for (let i = 0; i < count; i++) {
    const main = i === 0;
    const az = (i / (count - 1)) * Math.PI * 2 + seedRng() * 0.5;
    const lean = main ? 0.06 : 0.32 + seedRng() * 0.3;
    const up = [Math.cos(az) * Math.sin(lean), Math.cos(lean), Math.sin(az) * Math.sin(lean)];
    const ref = Math.abs(up[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1];
    let e1 = [up[1] * ref[2] - up[2] * ref[1], up[2] * ref[0] - up[0] * ref[2], up[0] * ref[1] - up[1] * ref[0]];
    const l1 = Math.hypot(...e1);
    e1 = e1.map((v) => v / l1);
    const e2 = [up[1] * e1[2] - up[2] * e1[1], up[2] * e1[0] - up[0] * e1[2], up[0] * e1[1] - up[1] * e1[0]];
    const off = main ? 0 : 0.22 + seedRng() * 0.12;
    spires.push({
      o: [Math.cos(az) * off, -0.62, Math.sin(az) * off],
      up, e1, e2,
      r: main ? 0.3 : 0.15 + seedRng() * 0.08,
      h: main ? 1.42 : 0.62 + seedRng() * 0.4,
      spin: seedRng() * Math.PI,
    });
  }
  // Face normals of each prism, so evaluation needs no trigonometry.
  for (const sp of spires) {
    sp.fc = [];
    sp.fs = [];
    for (let k = 0; k < 6; k++) {
      sp.fc.push(Math.cos(sp.spin + (k * Math.PI) / 3));
      sp.fs.push(Math.sin(sp.spin + (k * Math.PI) / 3));
    }
  }
  // Hexagonal prism faces and the six faces of the termination, about 52 degrees off the axis.
  const tA = Math.cos(0.9), tB = Math.sin(0.9);
  return (x, y, z) => {
    let d = 1e9;
    for (let i = 0; i < spires.length; i++) {
      const sp = spires[i];
      const px = x - sp.o[0], py = y - sp.o[1], pz = z - sp.o[2];
      const ly = px * sp.up[0] + py * sp.up[1] + pz * sp.up[2];
      const lx = px * sp.e1[0] + py * sp.e1[1] + pz * sp.e1[2];
      const lz = px * sp.e2[0] + py * sp.e2[1] + pz * sp.e2[2];
      let hex = -1e9;
      let cap = -1e9;
      for (let k = 0; k < 6; k++) {
        const f = lx * sp.fc[k] + lz * sp.fs[k];
        hex = Math.max(hex, f - sp.r);
        cap = Math.max(cap, f * tA + (ly - sp.h) * tB);
      }
      d = Math.min(d, Math.max(hex, cap, -ly - 0.3));
    }
    const rock = (Math.hypot(x / 0.78, (y + 0.78) / 0.26, z / 0.7) - 1) * 0.26 + sinNoise(x * 3, y * 3, z * 3) * 0.05;
    return smin(d, rock, 0.04);
  };
}

// Same stream as seededRandom() in modules/random.js, which can't load in a worker.
function seededRandom(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  let a = h >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Samples sdf on the N^3 nodes of a cube (min corner o, node spacing step); offY is added to y before sampling.
function sampleGrid(sdf, N, o, step, offY, progress) {
  const vals = new Float32Array(N * N * N);
  let idx = 0;
  for (let z = 0; z < N; z++) {
    const pz = o[2] + z * step;
    for (let y = 0; y < N; y++) {
      const py = o[1] + y * step + offY;
      for (let x = 0; x < N; x++) vals[idx++] = sdf(o[0] + x * step, py, pz);
    }
    if (progress && (z & 3) === 3) progress((z + 1) / N);
  }
  return vals;
}

// Axis-aligned bounds of the zero crossings on the grid edges.
function gridBounds(vals, N, o, step) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const strides = [1, N, N * N];
  const c = [0, 0, 0];
  for (let z = 0; z < N; z++) {
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const i = x + N * (y + N * z);
        const v = vals[i];
        c[0] = x;
        c[1] = y;
        c[2] = z;
        for (let k = 0; k < 3; k++) {
          if (c[k] === N - 1) continue;
          const w = vals[i + strides[k]];
          if ((v < 0) === (w < 0)) continue;
          const t = v / (v - w);
          for (let j = 0; j < 3; j++) {
            const p = o[j] + (c[j] + (j === k ? t : 0)) * step;
            if (p < min[j]) min[j] = p;
            if (p > max[j]) max[j] = p;
          }
        }
      }
    }
  }
  return { min, max };
}

// Clears crumbs under a fifth of the largest piece, so nothing floats free; returns a mask of them, or null.
function dropSmallIslands(vals, G, step) {
  const N3 = G * G * G;
  const labels = new Int32Array(N3).fill(-1);
  const queue = new Int32Array(N3);
  const sizes = [];
  for (let s = 0; s < N3; s++) {
    if (vals[s] >= 0 || labels[s] >= 0) continue;
    const id = sizes.length;
    let head = 0, tail = 0;
    queue[tail++] = s;
    labels[s] = id;
    while (head < tail) {
      const i = queue[head++];
      const x = i % G, y = ((i / G) | 0) % G, z = (i / (G * G)) | 0;
      const nb = [x > 0 ? i - 1 : -1, x < G - 1 ? i + 1 : -1, y > 0 ? i - G : -1, y < G - 1 ? i + G : -1, z > 0 ? i - G * G : -1, z < G - 1 ? i + G * G : -1];
      for (const j of nb) {
        if (j < 0 || vals[j] >= 0 || labels[j] >= 0) continue;
        labels[j] = id;
        queue[tail++] = j;
      }
    }
    sizes.push(tail);
  }
  const biggest = Math.max(0, ...sizes);
  let dropped = null;
  for (let i = 0; i < N3; i++) {
    if (labels[i] < 0 || sizes[labels[i]] >= biggest * 0.2) continue;
    vals[i] = step * 0.5;
    (dropped ??= new Uint8Array(N3))[i] = 1;
  }
  return dropped;
}

// Number of boundary nodes inside the solid (should be 0).
function countBoundaryInside(vals, G) {
  let n = 0;
  for (let z = 0; z < G; z++) {
    for (let y = 0; y < G; y++) {
      for (let x = 0; x < G; x++) {
        if (x > 0 && x < G - 1 && y > 0 && y < G - 1 && z > 0 && z < G - 1) continue;
        if (vals[x + G * (y + G * z)] < 0) n++;
      }
    }
  }
  return n;
}

// Trilinear value of the grid at p (grid units), with its gradient (per grid unit) written to g.
function trilinear(vals, N, fx, fy, fz, g) {
  const m = N - 1.0001;
  fx = fx < 0 ? 0 : fx > m ? m : fx;
  fy = fy < 0 ? 0 : fy > m ? m : fy;
  fz = fz < 0 ? 0 : fz > m ? m : fz;
  const x0 = fx | 0, y0 = fy | 0, z0 = fz | 0;
  const tx = fx - x0, ty = fy - y0, tz = fz - z0;
  const sY = N, sZ = N * N;
  const b = x0 + y0 * sY + z0 * sZ;
  const c000 = vals[b], c100 = vals[b + 1], c010 = vals[b + sY], c110 = vals[b + sY + 1];
  const c001 = vals[b + sZ], c101 = vals[b + sZ + 1], c011 = vals[b + sZ + sY], c111 = vals[b + sZ + sY + 1];
  const x00 = c000 + (c100 - c000) * tx, x10 = c010 + (c110 - c010) * tx;
  const x01 = c001 + (c101 - c001) * tx, x11 = c011 + (c111 - c011) * tx;
  const xy0 = x00 + (x10 - x00) * ty, xy1 = x01 + (x11 - x01) * ty;
  if (g) {
    const dx0 = (c100 - c000) + (c110 - c010 - c100 + c000) * ty;
    const dx1 = (c101 - c001) + (c111 - c011 - c101 + c001) * ty;
    g[0] = dx0 + (dx1 - dx0) * tz;
    g[1] = (x10 - x00) + (x11 - x01 - x10 + x00) * tz;
    g[2] = xy1 - xy0;
  }
  return xy0 + (xy1 - xy0) * tz;
}

// Ash origins (x, y, z, depth) and props (size, buoyancy, spinSeed, rand): an eighth on the crust, the rest through the volume.
// Packed by mesh: crumbs and chunks, then small grains (from crumbCount on), then fine dust (from bigCount on).
function sampleVolumeParticles(vals, G, o, step, count, rng) {
  const insideCells = [];
  const surfaceCells = [];
  const sY = G, sZ = G * G;
  for (let z = 0; z < G - 1; z++) {
    for (let y = 0; y < G - 1; y++) {
      for (let x = 0; x < G - 1; x++) {
        const b = x + y * sY + z * sZ;
        let n = 0;
        if (vals[b] < 0) n++;
        if (vals[b + 1] < 0) n++;
        if (vals[b + sY] < 0) n++;
        if (vals[b + sY + 1] < 0) n++;
        if (vals[b + sZ] < 0) n++;
        if (vals[b + sZ + 1] < 0) n++;
        if (vals[b + sZ + sY] < 0) n++;
        if (vals[b + sZ + sY + 1] < 0) n++;
        if (n === 8) insideCells.push(b);
        else if (n > 0) surfaceCells.push(b);
      }
    }
  }

  const origins = new Float32Array(count * 4);
  const props = new Float32Array(count * 4);
  const hasInside = insideCells.length > 0;
  const hasSurface = surfaceCells.length > 0;
  // Few on the crust, so the loose dust doesn't hold the piece's outline as a shell.
  const surfaceShare = hasInside ? 0.12 : 1.0;
  const inv = 1 / step;
  const g = [0, 0, 0];
  // 0 crumb or chunk, 1 small grain, 2 fine dust.
  const kind = new Uint8Array(count);

  for (let i = 0; i < count; i++) {
    const wantSurface = hasSurface && (rng() < surfaceShare || !hasInside);
    const cells = wantSurface ? surfaceCells : insideCells;
    let fx = 0, fy = 0, fz = 0, depth = 0;
    if (cells.length > 0) {
      const cell = cells[Math.floor(rng() * cells.length)];
      const cz = Math.floor(cell / sZ);
      const rem = cell - cz * sZ;
      const cy = Math.floor(rem / sY);
      const cx = rem - cy * sY;
      fx = cx + rng();
      fy = cy + rng();
      fz = cz + rng();
    }
    if (wantSurface) {
      // Project onto the crust, 0 .. 0.085 inside the surface, in grid units.
      const target = -Math.pow(rng(), 1.6) * 0.085;
      for (let it = 0; it < 2; it++) {
        const d = (trilinear(vals, G, fx, fy, fz, g) - target) * inv;
        const gl = Math.hypot(g[0], g[1], g[2]) || 1;
        const k = (d * 0.85) / gl;
        fx -= g[0] * k;
        fy -= g[1] * k;
        fz -= g[2] * k;
      }
      depth = Math.max(0, -trilinear(vals, G, fx, fy, fz, null));
    } else {
      depth = Math.max(0.02, -trilinear(vals, G, fx, fy, fz, null));
    }

    const i4 = i * 4;
    origins[i4] = o[0] + fx * step;
    origins[i4 + 1] = o[1] + fy * step;
    origins[i4 + 2] = o[2] + fz * step;
    origins[i4 + 3] = Math.min(1.0, depth * 3.5);

    // 72% fine dust, 21% small grains, 6% crumbs, 1% chunks; sizes skewed toward the fine end of each class.
    const rClass = rng();
    let size, buoyancy;
    if (rClass < 0.72) {
      kind[i] = 2;
      size = 0.08 + Math.pow(rng(), 1.4) * 0.18;
      buoyancy = 0.95 + rng() * 0.4;
    } else if (rClass < 0.93) {
      kind[i] = 1;
      size = 0.24 + Math.pow(rng(), 1.3) * 0.27;
      buoyancy = 0.6 + rng() * 0.35;
    } else if (rClass < 0.99) {
      size = 0.5 + Math.pow(rng(), 1.4) * 0.5;
      buoyancy = 0.3 + rng() * 0.3;
    } else {
      size = 0.9 + rng() * 0.55;
      buoyancy = 0.15 + rng() * 0.15;
    }
    props[i4] = size;
    props[i4 + 1] = buoyancy;
    props[i4 + 2] = rng() * 6.2831853;
    props[i4 + 3] = rng();
  }
  const sortedOrigins = new Float32Array(count * 4);
  const sortedProps = new Float32Array(count * 4);
  const counts = [0, 0, 0];
  for (let i = 0; i < count; i++) counts[kind[i]]++;
  const crumbCount = counts[0];
  const bigCount = counts[0] + counts[1];
  const next = [0, crumbCount, bigCount];
  for (let i = 0; i < count; i++) {
    const to = next[kind[i]]++ * 4;
    sortedOrigins.set(origins.subarray(i * 4, i * 4 + 4), to);
    sortedProps.set(props.subarray(i * 4, i * 4 + 4), to);
  }
  return { origins: sortedOrigins, props: sortedProps, crumbCount, bigCount };
}

// Lowest point of a piece: it hovers 0.42 over the floor (sculpture.js FLOOR_Y = -1.06).
const FLOOR_REST = -0.64;
const PROBE_BOUND = 1.5;

// Everything a shape needs in hovering local space: its grid and exact SDF, ash origins, seedOffset and rotation.
function buildShapeData({ name, key, G, count, probeRes = 48 }, progress = () => {}) {
  const rng = seededRandom(`dissolve:${key}`);
  const seedOffset = rng() * 25.0;
  const sdf = makeShapeSDF(name, rng);
  const rotationY = rng() * Math.PI * 2;

  const pStep = (PROBE_BOUND * 2) / (probeRes - 1);
  const pMin = [-PROBE_BOUND, -PROBE_BOUND, -PROBE_BOUND];
  const probe = sampleGrid(sdf, probeRes, pMin, pStep, 0, (f) => progress(f * 0.3));
  const bounds = gridBounds(probe, probeRes, pMin, pStep);
  const probeInside = countBoundaryInside(probe, probeRes);
  const yOffset = Number.isFinite(bounds.min[1]) ? FLOOR_REST - bounds.min[1] : 0;
  bounds.min[1] += yOffset;
  bounds.max[1] += yOffset;

  // Cube around the shifted shape plus a margin of two voxels, so no boundary node is inside.
  const center = [0, 1, 2].map((k) => (bounds.min[k] + bounds.max[k]) * 0.5);
  const half = Math.max(...[0, 1, 2].map((k) => (bounds.max[k] - bounds.min[k]) * 0.5));
  const bound = ((half + 0.04) * (G - 1)) / (G - 5);
  const step = (bound * 2) / (G - 1);
  const o = center.map((c) => c - bound);
  const vals = sampleGrid(sdf, G, o, step, -yOffset, (f) => progress(0.3 + f * 0.45));
  const dropped = dropSmallIslands(vals, G, step);
  const boundaryInside = probeInside + countBoundaryInside(vals, G);
  progress(0.75);

  const { origins, props, crumbCount, bigCount } = sampleVolumeParticles(vals, G, o, step, count, rng);
  progress(0.85);
  const surface = (x, y, z) => sdf(x, y - yOffset, z);
  return { vals, surface, dropped, o, center, bound, seedOffset, rotationY, origins, props, crumbCount, bigCount, boundaryInside };
}

export { SHAPE_NAMES, makeShapeSDF, buildShapeData };
