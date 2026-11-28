import { EXTENT } from "./shapes.js";
import { mulberry32 } from "./rd.js";

// Cell sites spread evenly over the comb's surface (macroSdf == 0) and relaxed into a mostly hexagonal packing, seeded
// from points already on it (`candidates`, xyz). Returned one per cell of an M³ grid (RGB: offset in the cell, A: random
// per cell) for the shader's 3×3×3 lookup.
function relaxSites({ macroSdf, macroGrad, cellScale, seed = 28, candidates }) {
  const rng = mulberry32(seed * 48611 + 7919);
  const spacing = 0.94 / cellScale;
  // cellW = 0.62 × spacing: a 3×3×3 lookup always holds the three nearest sites, and sites rarely share a cell.
  const M = Math.min(96, Math.max(24, Math.round((2 * EXTENT) / (spacing * 0.62))));
  const cellW = (2 * EXTENT) / M;
  const M2 = M * M;
  const M3 = M * M * M;
  const lim = EXTENT - cellW * 0.5;
  const toCell = (v) => Math.min(M - 1, Math.max(0, ((v + EXTENT) / cellW) | 0));
  const gOut = [0, 0, 0];

  const cand = Array.from(candidates);
  const nCand = (cand.length / 3) | 0;
  for (let i = nCand - 1; i > 0; i--) {
    const j = (rng() * (i + 1)) | 0;
    const i3 = i * 3;
    const j3 = j * 3;
    let t = cand[i3]; cand[i3] = cand[j3]; cand[j3] = t;
    t = cand[i3 + 1]; cand[i3 + 1] = cand[j3 + 1]; cand[j3 + 1] = t;
    t = cand[i3 + 2]; cand[i3 + 2] = cand[j3 + 2]; cand[j3 + 2] = t;
  }

  // Poisson-disc seeding at 0.8 × spacing, a little over-packed so the repulsion fills the surface.
  const head = new Int32Array(M3);
  head.fill(-1);
  const sx = [];
  const sy = [];
  const sz = [];
  const nextInit = [];
  const minInit2 = (spacing * 0.80) * (spacing * 0.80);

  for (let i = 0; i < nCand; i++) {
    const px = cand[i * 3];
    const py = cand[i * 3 + 1];
    const pz = cand[i * 3 + 2];
    const cx = toCell(px);
    const cy = toCell(py);
    const cz = toCell(pz);
    let ok = true;
    for (let dz = -1; dz <= 1 && ok; dz++) {
      const nz = cz + dz;
      if (nz < 0 || nz >= M) continue;
      for (let dy = -1; dy <= 1 && ok; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= M) continue;
        for (let dx = -1; dx <= 1 && ok; dx++) {
          const nx = cx + dx;
          if (nx < 0 || nx >= M) continue;
          for (let j = head[nx + ny * M + nz * M2]; j !== -1; j = nextInit[j]) {
            const ex = px - sx[j];
            const ey = py - sy[j];
            const ez = pz - sz[j];
            if (ex * ex + ey * ey + ez * ez < minInit2) {
              ok = false;
              break;
            }
          }
        }
      }
    }
    if (!ok) continue;
    const id = sx.length;
    sx.push(px);
    sy.push(py);
    sz.push(pz);
    const cIdx = cx + cy * M + cz * M2;
    nextInit.push(head[cIdx]);
    head[cIdx] = id;
  }

  // Relaxation: steep short-range repulsion along the surface, with momentum to slide past defects.
  const count = sx.length;
  const nxArr = new Float32Array(count);
  const nyArr = new Float32Array(count);
  const nzArr = new Float32Array(count);
  const vx = new Float32Array(count);
  const vy = new Float32Array(count);
  const vz = new Float32Array(count);
  const fx = new Float32Array(count);
  const fy = new Float32Array(count);
  const fz = new Float32Array(count);
  const nextArr = new Int32Array(count);

  const rCut = spacing * 1.85;
  const rCut2 = rCut * rCut;
  const invSpacing = 1.0 / spacing;
  const hRad = Math.min(3, Math.ceil(rCut / cellW));
  const totalIters = 40;

  for (let iter = 0; iter < totalIters; iter++) {
    // Normals are refreshed every few passes.
    if (iter % 6 === 0) {
      for (let i = 0; i < count; i++) {
        macroGrad(sx[i], sy[i], sz[i], gOut);
        nxArr[i] = gOut[0];
        nyArr[i] = gOut[1];
        nzArr[i] = gOut[2];
      }
    }

    head.fill(-1);
    for (let i = 0; i < count; i++) {
      const cIdx = toCell(sx[i]) + toCell(sy[i]) * M + toCell(sz[i]) * M2;
      nextArr[i] = head[cIdx];
      head[cIdx] = i;
    }

    fx.fill(0);
    fy.fill(0);
    fz.fill(0);

    for (let i = 0; i < count; i++) {
      const px = sx[i];
      const py = sy[i];
      const pz = sz[i];
      const cx = toCell(px);
      const cy = toCell(py);
      const cz = toCell(pz);

      for (let dz = -hRad; dz <= hRad; dz++) {
        const nz = cz + dz;
        if (nz < 0 || nz >= M) continue;
        for (let dy = -hRad; dy <= hRad; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= M) continue;
          for (let dx = -hRad; dx <= hRad; dx++) {
            const nx = cx + dx;
            if (nx < 0 || nx >= M) continue;
            for (let j = head[nx + ny * M + nz * M2]; j !== -1; j = nextArr[j]) {
              if (j <= i) continue;
              const rx = px - sx[j];
              const ry = py - sy[j];
              const rz = pz - sz[j];
              const d2 = rx * rx + ry * ry + rz * rz;
              if (d2 > 1e-8 && d2 < rCut2) {
                const dist = Math.sqrt(d2);
                // (1 - d/rCut)² / (d/spacing)⁵
                const dn = Math.max(dist * invSpacing, 0.35);
                const dn2 = dn * dn;
                const u = 1.0 - dist / rCut;
                const mag = (u * u) / (dn2 * dn2 * dn * dist + 1e-5);
                const dfx = rx * mag;
                const dfy = ry * mag;
                const dfz = rz * mag;
                fx[i] += dfx; fy[i] += dfy; fz[i] += dfz;
                fx[j] -= dfx; fy[j] -= dfy; fz[j] -= dfz;
              }
            }
          }
        }
      }
    }

    // Large damped moves early, settling later.
    const tNorm = iter / (totalIters - 1);
    const maxMove = spacing * (0.22 * (1.0 - 0.78 * tNorm));
    const gain = spacing * 0.28 * (1.0 - 0.62 * tNorm);
    const drag = iter < 26 ? 0.68 : 0.42;

    for (let i = 0; i < count; i++) {
      const nx = nxArr[i];
      const ny = nyArr[i];
      const nz = nzArr[i];
      const fn = fx[i] * nx + fy[i] * ny + fz[i] * nz;
      const tx = fx[i] - fn * nx;
      const ty = fy[i] - fn * ny;
      const tz = fz[i] - fn * nz;

      let nvx = vx[i] * drag + tx * gain;
      let nvy = vy[i] * drag + ty * gain;
      let nvz = vz[i] * drag + tz * gain;
      const vn = nvx * nx + nvy * ny + nvz * nz;
      nvx -= vn * nx;
      nvy -= vn * ny;
      nvz -= vn * nz;
      const vl = Math.hypot(nvx, nvy, nvz);
      if (vl > maxMove) {
        const s = maxMove / vl;
        nvx *= s; nvy *= s; nvz *= s;
      }
      vx[i] = nvx; vy[i] = nvy; vz[i] = nvz;

      let px = sx[i] + nvx;
      let py = sy[i] + nvy;
      let pz = sz[i] + nvz;
      // Back onto the surface.
      const d = macroSdf(px, py, pz);
      px -= nx * d;
      py -= ny * d;
      pz -= nz * d;
      sx[i] = Math.min(lim, Math.max(-lim, px));
      sy[i] = Math.min(lim, Math.max(-lim, py));
      sz[i] = Math.min(lim, Math.max(-lim, pz));
    }
  }

  // One site per grid cell.
  const data = new Uint8Array(M3 * 4);
  for (let i = 0; i < count; i++) {
    const cx = toCell(sx[i]);
    const cy = toCell(sy[i]);
    const cz = toCell(sz[i]);
    const o = (cx + cy * M + cz * M2) * 4;
    if (data[o + 3] !== 0) continue;
    data[o] = Math.min(1, Math.max(0, (sx[i] + EXTENT) / cellW - cx)) * 255;
    data[o + 1] = Math.min(1, Math.max(0, (sy[i] + EXTENT) / cellW - cy)) * 255;
    data[o + 2] = Math.min(1, Math.max(0, (sz[i] + EXTENT) / cellW - cz)) * 255;
    data[o + 3] = 1 + ((rng() * 254) | 0);
  }
  return { data, M, cellW, spacing };
}

export { relaxSites };
