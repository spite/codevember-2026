// Builds a comb off the main thread. The reaction-diffusion splits the shape into two interleaved channels; the comb
// is the sheet between them, thickened and opened up with round holes, then cut flat by the shape's faces. Meshed, and
// the cell sites relaxed over its surface.
import { EXTENT, evaluateShape, loadGrid, getGrid, computeShapeMinY } from "./shapes.js";
import { growComb, mulberry32 } from "./rd.js";
import { extractSurfaceNets } from "./surfaceNets.js";
import { relaxSites } from "./voronoiSites.js";

function smax(a, b, k) {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.max(a, b) + h * h * k * 0.25;
}

// 1 for every solid voxel outside the largest 6-connected piece, dilated a voxel so the cut lands in the gaps.
function loosePieces(solid, L) {
  const L2 = L * L;
  const label = new Int32Array(solid.length);
  const stack = new Int32Array(solid.length);
  const sizes = [0];
  for (let i = 0; i < solid.length; i++) {
    if (!solid[i] || label[i]) continue;
    const id = sizes.length;
    let top = 0, size = 0;
    stack[top++] = i;
    label[i] = id;
    while (top) {
      const c = stack[--top];
      size++;
      const x = c % L, y = ((c / L) | 0) % L, z = (c / L2) | 0;
      if (x > 0 && solid[c - 1] && !label[c - 1]) { label[c - 1] = id; stack[top++] = c - 1; }
      if (x < L - 1 && solid[c + 1] && !label[c + 1]) { label[c + 1] = id; stack[top++] = c + 1; }
      if (y > 0 && solid[c - L] && !label[c - L]) { label[c - L] = id; stack[top++] = c - L; }
      if (y < L - 1 && solid[c + L] && !label[c + L]) { label[c + L] = id; stack[top++] = c + L; }
      if (z > 0 && solid[c - L2] && !label[c - L2]) { label[c - L2] = id; stack[top++] = c - L2; }
      if (z < L - 1 && solid[c + L2] && !label[c + L2]) { label[c + L2] = id; stack[top++] = c + L2; }
    }
    sizes.push(size);
  }
  let best = 0;
  for (let i = 1; i < sizes.length; i++) if (sizes[i] > sizes[best]) best = i;
  const out = new Float32Array(solid.length);
  for (let i = 0; i < solid.length; i++) {
    if (!label[i] || label[i] === best) continue;
    out[i] = 1;
  }
  const grown = new Float32Array(out);
  for (let i = 0; i < out.length; i++) {
    if (!out[i]) continue;
    const x = i % L, y = ((i / L) | 0) % L, z = (i / L2) | 0;
    for (const [n, ok] of [[i - 1, x > 0], [i + 1, x < L - 1], [i - L, y > 0], [i + L, y < L - 1], [i - L2, z > 0], [i + L2, z < L - 1]])
      if (ok && label[n] !== best) grown[n] = 1;
  }
  return grown;
}

function blur(src, G, r) {
  const out = new Float32Array(src);
  const tmp = new Float32Array(src.length);
  const strides = [1, G, G * G];
  for (const st of strides) {
    tmp.set(out);
    for (let i = 0; i < src.length; i++) {
      const c = ((i / st) | 0) % G;
      let s = 0, n = 0;
      for (let d = -r; d <= r; d++) {
        const cc = c + d;
        if (cc < 0 || cc >= G) continue;
        s += tmp[i + d * st];
        n++;
      }
      out[i] = s / n;
    }
  }
  return out;
}

// What depends only on the shape: where it rests and its case's mesh.
const perShape = {};
function shapeParts(shape, edge) {
  if (perShape[shape]) return perShape[shape];
  const caseSdf = (x, y, z) => evaluateShape(shape, x, y, z, edge) - 0.016;
  const caseGrad = (x, y, z, out) => {
    const h = 0.01;
    out[0] = (caseSdf(x + h, y, z) - caseSdf(x - h, y, z)) / (2 * h);
    out[1] = (caseSdf(x, y + h, z) - caseSdf(x, y - h, z)) / (2 * h);
    out[2] = (caseSdf(x, y, z + h) - caseSdf(x, y, z - h)) / (2 * h);
  };
  return (perShape[shape] = { bottom: computeShapeMinY(shape, edge), caseMesh: extractSurfaceNets(caseSdf, caseGrad, 44, EXTENT) });
}

function build({ shape, edge = 0.03, preset, seed, cellScale, thickness = 0.12, openings = 0.5, meshRes = 80 }) {
  const comb = growComb({ shape, edge, preset, seed });
  const { smooth, G } = comb;
  const parts = shapeParts(shape, edge);

  const inv = G / (2 * EXTENT);
  const sampleV = (x, y, z) => {
    const fx = Math.min(G - 1.001, Math.max(0, (x + EXTENT) * inv - 0.5));
    const fy = Math.min(G - 1.001, Math.max(0, (y + EXTENT) * inv - 0.5));
    const fz = Math.min(G - 1.001, Math.max(0, (z + EXTENT) * inv - 0.5));
    const ix = fx | 0, iy = fy | 0, iz = fz | 0;
    const tx = fx - ix, ty = fy - iy, tz = fz - iz;
    const o = ix + G * (iy + G * iz);
    const G2 = G * G;
    const a = smooth[o] + (smooth[o + 1] - smooth[o]) * tx;
    const b = smooth[o + G] + (smooth[o + G + 1] - smooth[o + G]) * tx;
    const c = smooth[o + G2] + (smooth[o + G2 + 1] - smooth[o + G2]) * tx;
    const d = smooth[o + G2 + G] + (smooth[o + G2 + G + 1] - smooth[o + G2 + G]) * tx;
    const ab = a + (b - a) * ty;
    const cd = c + (d - c) * ty;
    return ab + (cd - ab) * tz;
  };

  // Scale V into distance by its mean slope at the surface, so Newton steps and the flat cut behave.
  let slope = 0;
  let n = 0;
  const voxel = (2 * EXTENT) / G;
  for (let z = 1; z < G - 1; z++)
    for (let y = 1; y < G - 1; y++)
      for (let x = 1; x < G - 1; x++) {
        const i = x + G * (y + G * z);
        if (Math.abs(smooth[i] - comb.iso) > 0.03) continue;
        const gx = smooth[i + 1] - smooth[i - 1];
        const gy = smooth[i + G] - smooth[i - G];
        const gz = smooth[i + G * G] - smooth[i - G * G];
        slope += Math.hypot(gx, gy, gz) / (2 * voxel);
        n++;
      }
  const S = n ? n / slope : 0.3;

  // Holes: where a second, slower gyroid rises past a threshold. openings 0 = none, 1 = many.
  const rng = mulberry32(seed * 7717 + 31);
  const hp = [rng() * 6.283, rng() * 6.283, rng() * 6.283];
  const hf = 4.2;
  const holeT = 1.45 - openings * 1.0;
  const holeField = (x, y, z) => {
    const ax = x * hf + hp[0], ay = y * hf + hp[1], az = z * hf + hp[2];
    return Math.sin(ax) * Math.cos(ay) + Math.sin(ay) * Math.cos(az) + Math.sin(az) * Math.cos(ax);
  };
  const sheet = (x, y, z) => smax(Math.abs(comb.iso - sampleV(x, y, z)) * S - thickness * 0.5, (holeField(x, y, z) - holeT) / (hf * 1.2), 0.04);
  // Sheets touch the faces only in places (cut flat there, as against the case) and stop short of them elsewhere.
  const tp = [rng() * 6.283, rng() * 6.283, rng() * 6.283];
  const tf = 2.6;
  // The bottom face always carries the comb, so the piece stands on it.
  const { bottom } = parts;
  const recess = (x, y, z) => {
    const b = Math.min(1, Math.max(0, (y - bottom - 0.06) / 0.22));
    const ax = x * tf + tp[0], ay = y * tf + tp[1], az = z * tf + tp[2];
    const g = Math.sin(ax) * Math.cos(ay) + Math.sin(ay) * Math.cos(az) + Math.sin(az) * Math.cos(ax);
    const t = Math.min(1, Math.max(0, (g + 0.1) / 0.6));
    return 0.16 * t * t * (3 - 2 * t) * b * b * (3 - 2 * b);
  };
  const combSdf = (x, y, z) => {
    const ds = evaluateShape(shape, x, y, z, edge);
    return smax(ds, smax(sheet(x, y, z), ds + recess(x, y, z), 0.07), 0.012);
  };
  // Loose fragments would float in the air: only the largest connected piece is kept.
  const L = 56;
  const lStep = (2 * EXTENT) / (L - 1);
  const solid = new Uint8Array(L * L * L);
  for (let z = 0, i = 0; z < L; z++)
    for (let y = 0; y < L; y++)
      for (let x = 0; x < L; x++, i++) solid[i] = combSdf(-EXTENT + x * lStep, -EXTENT + y * lStep, -EXTENT + z * lStep) < 0 ? 1 : 0;
  const removed = loosePieces(solid, L);
  const sampleRemoved = (x, y, z) => {
    const fx = Math.min(L - 1.001, Math.max(0, (x + EXTENT) / lStep));
    const fy = Math.min(L - 1.001, Math.max(0, (y + EXTENT) / lStep));
    const fz = Math.min(L - 1.001, Math.max(0, (z + EXTENT) / lStep));
    const ix = fx | 0, iy = fy | 0, iz = fz | 0;
    const tx = fx - ix, ty = fy - iy, tz = fz - iz;
    const o = ix + L * (iy + L * iz);
    const L2 = L * L;
    const a = removed[o] + (removed[o + 1] - removed[o]) * tx;
    const b = removed[o + L] + (removed[o + L + 1] - removed[o + L]) * tx;
    const c = removed[o + L2] + (removed[o + L2 + 1] - removed[o + L2]) * tx;
    const d = removed[o + L2 + L] + (removed[o + L2 + L + 1] - removed[o + L2 + L]) * tx;
    const ab = a + (b - a) * ty;
    return ab + (c + (d - c) * ty - ab) * tz;
  };
  const macroSdf = (x, y, z) => combSdf(x, y, z) + sampleRemoved(x, y, z) * 0.3;
  const e = 0.012;
  const gradRaw = (x, y, z, out) => {
    out[0] = (macroSdf(x + e, y, z) - macroSdf(x - e, y, z)) / (2 * e);
    out[1] = (macroSdf(x, y + e, z) - macroSdf(x, y - e, z)) / (2 * e);
    out[2] = (macroSdf(x, y, z + e) - macroSdf(x, y, z - e)) / (2 * e);
  };
  const gradUnit = (x, y, z, out) => {
    gradRaw(x, y, z, out);
    const l = Math.hypot(out[0], out[1], out[2]) || 1;
    out[0] /= l;
    out[1] /= l;
    out[2] /= l;
  };

  const mesh = extractSurfaceNets(macroSdf, gradRaw, meshRes, EXTENT);
  // The mesh's vertices already lie on the surface: they seed the cell sites.
  const sites = relaxSites({ macroSdf, macroGrad: gradUnit, cellScale, seed, candidates: mesh.position });

  // The volume's R and G describe the sheet, not the raw pattern.
  const vol = comb.data;
  const cover = new Float32Array(G * G * G);
  for (let z = 0, i = 0; z < G; z++)
    for (let y = 0; y < G; y++)
      for (let x = 0; x < G; x++, i++) {
        const d = macroSdf(-EXTENT + (x + 0.5) * voxel, -EXTENT + (y + 0.5) * voxel, -EXTENT + (z + 0.5) * voxel);
        vol[i * 4] = Math.min(1, Math.max(0, 0.5 - d * 4)) * 255;
        cover[i] = d < 0 ? 1 : Math.max(0, 1 - d / voxel);
      }
  const blurred = blur(cover, G, 3);
  for (let i = 0; i < cover.length; i++) vol[i * 4 + 1] = Math.min(1, blurred[i] * 1.6) * 255;

  // Copies, since the cached mesh can't be transferred. The piece rests on the shape's own bottom, so a case doesn't move.
  const { position, normal, index } = parts.caseMesh;
  return { G, volume: comb.data, mesh, caseMesh: { position: position.slice(), normal: normal.slice(), index: index.slice() }, sites, minY: bottom };
}

// Requests that a newer one has replaced while this worker was busy are skipped.
let latest = 0;
self.onmessage = async ({ data }) => {
  latest = data.id;
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (data.id !== latest) return;
  try {
    await loadGrid(data.shape);
    const r = build(data);
    // A grid shape's field goes back too, for the case: the page never bakes it itself.
    const grid = getGrid(data.shape)?.slice() ?? null;
    self.postMessage({ id: data.id, key: data.key, shape: data.shape, ...r, grid }, [r.volume.buffer, r.mesh.position.buffer, r.mesh.normal.buffer, r.mesh.index.buffer, r.sites.data.buffer, r.caseMesh.position.buffer, r.caseMesh.normal.buffer, r.caseMesh.index.buffer, ...(grid ? [grid.buffer] : [])]);
  } catch (err) {
    self.postMessage({ id: data.id, key: data.key, error: String(err?.stack ?? err) });
  }
};
