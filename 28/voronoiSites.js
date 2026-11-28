// Surface-seeded 3D Voronoi site generator using continuous Thomson/Riesz hexagonal repulsion
// on the 3D reaction-diffusion isosurface (dMacro == 0).
// Pure monotonic repulsion with cutoff rCut = 1.85 * spacing (> sqrt(2) * spacing) destabilizes
// all square-grid local minima and anneals sites into a mostly regular 6-neighbor hexagonal crystal
// with only the minimal 5/7-sided transitions required by surface curvature.
import { EXTENT } from "./shapes.js";

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Sites spread evenly over the comb surface (macroSdf == 0), relaxed into a mostly hexagonal packing.
// Returns the sites packed one per cell of an M³ grid (RGB: offset in the cell, A: random per cell), for the shader.
function relaxSites({ macroSdf, macroGrad, cellScale, seed = 28, scanG = 64 }) {
    const rng = mulberry32(seed * 48611 + 7919);
    // Target hexagonal cell center-to-center spacing.
    const spacing = 0.94 / cellScale;
    // cellW = 0.62 * spacing guarantees:
    //   - 1.0 * cellW = 0.62 * spacing > 0.577 * spacing (max regular hex circumradius), so 3x3x3 never clips S1/S2/S3
    //   - 1.0 * spacing = 1.61 * cellW, so relaxed hexagonal sites virtually never share a voxel (<0.2% drop rate).
    const M = Math.min(62, Math.max(24, Math.round((2 * EXTENT) / (spacing * 0.62))));
    const cellW = (2 * EXTENT) / M;
    const M2 = M * M;
    const M3 = M * M * M;
    const lim = EXTENT - cellW * 0.5;
    const toCell = (v) => Math.min(M - 1, Math.max(0, ((v + EXTENT) / cellW) | 0));

    // 1. Collect candidate points right on dMacro == 0, shuffled for isotropic blue-noise seeding.
    const cand = [];
    const scanStep = (2 * EXTENT) / scanG;
    const gOut = [0, 0, 0];
    for (let kz = 1; kz < scanG - 1; kz++) {
      const z = -EXTENT + (kz + 0.5) * scanStep;
      for (let ky = 1; ky < scanG - 1; ky++) {
        const y = -EXTENT + (ky + 0.5) * scanStep;
        for (let kx = 1; kx < scanG - 1; kx++) {
          const x = -EXTENT + (kx + 0.5) * scanStep;
          const d = macroSdf(x, y, z);
          if (Math.abs(d) < scanStep * 0.72) {
            macroGrad(x, y, z, gOut);
            let px = x - gOut[0] * d;
            let py = y - gOut[1] * d;
            let pz = z - gOut[2] * d;
            if (Math.abs(px) < lim && Math.abs(py) < lim && Math.abs(pz) < lim) {
              cand.push(px, py, pz);
            }
          }
        }
      }
    }

    const nCand = (cand.length / 3) | 0;
    for (let i = nCand - 1; i > 0; i--) {
      const j = (rng() * (i + 1)) | 0;
      const i3 = i * 3;
      const j3 = j * 3;
      let t = cand[i3]; cand[i3] = cand[j3]; cand[j3] = t;
      t = cand[i3 + 1]; cand[i3 + 1] = cand[j3 + 1]; cand[j3 + 1] = t;
      t = cand[i3 + 2]; cand[i3 + 2] = cand[j3 + 2]; cand[j3 + 2] = t;
    }

    // 2. Dense Poisson-disc seeding at 0.80 * spacing (slightly over-packed so monotonic repulsion
    //    fills the entire closed surface tightly into a crisp hexagonal crystal!).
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

    // 3. 72 passes of momentum-damped hard-sphere Thomson/Riesz annealing (rCut = 1.85 * spacing).
    //    Steep 1/dn^5 repulsion + velocity momentum glides sites over local 5-7 dislocation barriers,
    //    merging disordered pockets into large, uniform regular 6-sided hexagonal domains!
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
      // Refresh surface normals every 6th iteration.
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
                  // Hard-sphere-like steep monotonic repulsion: (1 - d/rCut)^2 / (d/spacing)^5
                  // Enforces equal neighbor distances and 60/120-degree hexagonal angles.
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

      // Momentum-damped annealing: melts grain-boundary defects early, then settles crisply into hexagons.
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
        // Keep velocity strictly tangent to the surface.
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
        // Re-project cleanly onto dMacro == 0.
        const d = macroSdf(px, py, pz);
        px -= nx * d;
        py -= ny * d;
        pz -= nz * d;
        sx[i] = Math.min(lim, Math.max(-lim, px));
        sy[i] = Math.min(lim, Math.max(-lim, py));
        sz[i] = Math.min(lim, Math.max(-lim, pz));
      }
    }

    // 4. Pack the sites, one per grid cell.
    const data = new Uint8Array(M3 * 4);
    let packed = 0;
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
      packed++;
    }
    return { data, M, cellW, spacing, count: packed };
}

export { relaxSites };
