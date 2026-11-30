// Fine Surface Nets skin of a shape's exact SDF, meshed only in a band around the coarse grid's surface, with
// vertices Newton-snapped onto the exact surface and exact smooth normals. Runs in volumeWorker.js, so no imports.

const EA = [0, 2, 4, 6, 0, 1, 4, 5, 0, 1, 2, 3];
const EB = [1, 3, 5, 7, 2, 3, 6, 7, 4, 5, 6, 7];
const CX = [0, 1, 0, 1, 0, 1, 0, 1];
const CY = [0, 0, 1, 1, 0, 0, 1, 1];
const CZ = [0, 0, 0, 0, 1, 1, 1, 1];

// Tetrahedral gradient of f at p: unit direction into n, length returned.
function gradient(f, x, y, z, e, n) {
  const a = f(x + e, y - e, z - e);
  const b = f(x - e, y - e, z + e);
  const c = f(x - e, y + e, z - e);
  const d = f(x + e, y + e, z + e);
  const nx = a - b - c + d, ny = -a - b + c + d, nz = -a + b - c + d;
  const l = Math.hypot(nx, ny, nz) || 1;
  n[0] = nx / l;
  n[1] = ny / l;
  n[2] = nz / l;
  return l / (4 * e);
}

// f: exact SDF; coarse: the G^3 grid it was sampled into (min corner o, edge 2 * bound); dropped: coarse nodes cleared
// as crumbs (or null). R: nodes per edge of the fine grid over the same box.
function buildSkin(f, { coarse, G, o, bound, dropped, R }) {
  const step = (2 * bound) / (R - 1);
  const cInv = (G - 1) / (2 * bound);
  const band = (2.2 * 2 * bound) / (G - 1);
  const R2 = R * R;
  const vals = new Float32Array(R2 * R);
  const sY = G, sZ = G * G;

  let idx = 0;
  for (let z = 0; z < R; z++) {
    const pz = o[2] + z * step;
    const fz = Math.min(pz - o[2], 2 * bound) * cInv;
    const z0 = Math.min(G - 2, fz | 0), tz = fz - z0;
    for (let y = 0; y < R; y++) {
      const py = o[1] + y * step;
      const fy = Math.min(py - o[1], 2 * bound) * cInv;
      const y0 = Math.min(G - 2, fy | 0), ty = fy - y0;
      for (let x = 0; x < R; x++, idx++) {
        const px = o[0] + x * step;
        const fx = Math.min(px - o[0], 2 * bound) * cInv;
        const x0 = Math.min(G - 2, fx | 0), tx = fx - x0;
        const b = x0 + y0 * sY + z0 * sZ;
        const c00 = coarse[b] + (coarse[b + 1] - coarse[b]) * tx;
        const c10 = coarse[b + sY] + (coarse[b + sY + 1] - coarse[b + sY]) * tx;
        const c01 = coarse[b + sZ] + (coarse[b + sZ + 1] - coarse[b + sZ]) * tx;
        const c11 = coarse[b + sZ + sY] + (coarse[b + sZ + sY + 1] - coarse[b + sZ + sY]) * tx;
        const c0 = c00 + (c10 - c00) * ty;
        const c = c0 + (c01 + (c11 - c01) * ty - c0) * tz;
        if (c > band || c < -band) {
          vals[idx] = c;
          continue;
        }
        if (dropped && (dropped[b] | dropped[b + 1] | dropped[b + sY] | dropped[b + sY + 1] | dropped[b + sZ] | dropped[b + sZ + 1] | dropped[b + sZ + sY] | dropped[b + sZ + sY + 1])) {
          vals[idx] = band;
          continue;
        }
        vals[idx] = f(px, py, pz);
      }
    }
  }

  const cellVert = new Int32Array(R2 * R);
  const pos = [];
  const nrm = [];
  const cv = new Float32Array(8);
  const n = [0, 0, 0];
  const e = step * 0.05;
  for (let z = 0; z < R - 1; z++) {
    for (let y = 0; y < R - 1; y++) {
      for (let x = 0; x < R - 1; x++) {
        const base = x + y * R + z * R2;
        let mask = 0;
        for (let k = 0; k < 8; k++) {
          const v = vals[base + CX[k] + CY[k] * R + CZ[k] * R2];
          cv[k] = v;
          if (v < 0) mask |= 1 << k;
        }
        if (mask === 0 || mask === 255) {
          cellVert[base] = -1;
          continue;
        }
        let sx = 0, sy = 0, sz = 0, cnt = 0;
        for (let k = 0; k < 12; k++) {
          const a = EA[k], b = EB[k];
          const va = cv[a], vb = cv[b];
          if ((va < 0) === (vb < 0)) continue;
          const t = va / (va - vb);
          sx += CX[a] + (CX[b] - CX[a]) * t;
          sy += CY[a] + (CY[b] - CY[a]) * t;
          sz += CZ[a] + (CZ[b] - CZ[a]) * t;
          cnt++;
        }
        let px = o[0] + (x + sx / cnt) * step;
        let py = o[1] + (y + sy / cnt) * step;
        let pz = o[2] + (z + sz / cnt) * step;
        // Newton along the gradient (these SDFs aren't unit-gradient), kept near the cell.
        for (let it = 0; it < 2; it++) {
          const d = f(px, py, pz);
          const g = Math.max(gradient(f, px, py, pz, e, n), 0.05);
          const t = Math.max(-0.7 * step, Math.min(0.7 * step, d / g));
          px -= t * n[0];
          py -= t * n[1];
          pz -= t * n[2];
        }
        gradient(f, px, py, pz, step * 0.3, n);
        cellVert[base] = pos.length / 3;
        pos.push(px, py, pz);
        nrm.push(n[0], n[1], n[2]);
      }
    }
  }

  const idxOut = [];
  const quad = (a, b, c, d, flip) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) idxOut.push(a, c, b, a, d, c);
    else idxOut.push(a, b, c, a, c, d);
  };
  for (let z = 1; z < R - 1; z++) {
    for (let y = 1; y < R - 1; y++) {
      for (let x = 1; x < R - 1; x++) {
        const base = x + y * R + z * R2;
        const s0 = vals[base] < 0;
        if ((vals[base + 1] < 0) !== s0) quad(cellVert[base - R - R2], cellVert[base - R2], cellVert[base], cellVert[base - R], !s0);
        if ((vals[base + R] < 0) !== s0) quad(cellVert[base - 1 - R2], cellVert[base - 1], cellVert[base], cellVert[base - R2], !s0);
        if ((vals[base + R2] < 0) !== s0) quad(cellVert[base - 1 - R], cellVert[base - R], cellVert[base], cellVert[base - 1], !s0);
      }
    }
  }
  return { positions: new Float32Array(pos), normals: new Float32Array(nrm), indices: new Uint32Array(idxOut) };
}

export { buildSkin };
