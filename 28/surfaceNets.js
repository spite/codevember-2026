// Surface nets: one vertex per cell the surface crosses, projected onto it, and a quad across every crossed edge.
// Returns plain arrays so it runs in a worker.
const CUBE_EDGES = [
  [0, 1], [2, 3], [4, 5], [6, 7],
  [0, 2], [1, 3], [4, 6], [5, 7],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

const CORNER_OFFSETS = [
  [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0],
  [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1],
];

function extractSurfaceNets(evalFn, gradFn, res, extent) {
  const N = res;
  const N2 = N * N;
  const N3 = N * N * N;
  const step = (2 * extent) / (N - 1);

  // 1. Evaluate scalar field on grid nodes.
  const field = new Float32Array(N3);
  for (let z = 0, idx = 0; z < N; z++) {
    const wz = -extent + z * step;
    for (let y = 0; y < N; y++) {
      const wy = -extent + y * step;
      for (let x = 0; x < N; x++, idx++) {
        field[idx] = evalFn(-extent + x * step, wy, wz);
      }
    }
  }

  // 2. For each active cube (containing a sign change), place 1 vertex at the average
  //    of all sign-change edge crossings and refine 1 Newton step onto d == 0.
  const cellVert = new Int32Array(N3);
  cellVert.fill(-1);
  const posList = [];
  const normList = [];
  const vals = new Float32Array(8);
  const gOut = [0, 0, 0];

  for (let z = 0; z < N - 1; z++) {
    const zOff = z * N2;
    for (let y = 0; y < N - 1; y++) {
      const yOff = zOff + y * N;
      for (let x = 0; x < N - 1; x++) {
        const o = yOff + x;
        vals[0] = field[o];
        vals[1] = field[o + 1];
        vals[2] = field[o + N];
        vals[3] = field[o + N + 1];
        vals[4] = field[o + N2];
        vals[5] = field[o + N2 + 1];
        vals[6] = field[o + N2 + N];
        vals[7] = field[o + N2 + N + 1];

        let mask = 0;
        for (let c = 0; c < 8; c++) {
          if (vals[c] < 0) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;

        let sx = 0;
        let sy = 0;
        let sz = 0;
        let crossings = 0;
        for (let e = 0; e < 12; e++) {
          const a = CUBE_EDGES[e][0];
          const b = CUBE_EDGES[e][1];
          const va = vals[a];
          const vb = vals[b];
          if ((va < 0) === (vb < 0)) continue;
          const t = va / (va - vb);
          const ca = CORNER_OFFSETS[a];
          const cb = CORNER_OFFSETS[b];
          sx += ca[0] + (cb[0] - ca[0]) * t;
          sy += ca[1] + (cb[1] - ca[1]) * t;
          sz += ca[2] + (cb[2] - ca[2]) * t;
          crossings++;
        }
        if (crossings === 0) continue;

        const invC = 1 / crossings;
        let px = -extent + (x + sx * invC) * step;
        let py = -extent + (y + sy * invC) * step;
        let pz = -extent + (z + sz * invC) * step;

        // One Newton step onto the surface, kept within the cell.
        gradFn(px, py, pz, gOut);
        const d = evalFn(px, py, pz);
        const g2 = gOut[0] * gOut[0] + gOut[1] * gOut[1] + gOut[2] * gOut[2];
        if (g2 > 1e-8) {
          const s = Math.max(-step * 0.5, Math.min(step * 0.5, d / Math.sqrt(g2))) / Math.sqrt(g2);
          px -= gOut[0] * s;
          py -= gOut[1] * s;
          pz -= gOut[2] * s;
        }
        gradFn(px, py, pz, gOut);
        const gl = Math.hypot(gOut[0], gOut[1], gOut[2]) || 1;
        gOut[0] /= gl;
        gOut[1] /= gl;
        gOut[2] /= gl;

        cellVert[o] = (posList.length / 3) | 0;
        posList.push(px, py, pz);
        normList.push(gOut[0], gOut[1], gOut[2]);
      }
    }
  }

  // 3. Emit outward-wound quads across each interior grid edge with a sign change.
  const indices = [];
  const emitQuad = (a, b, c, d, flip) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) {
      indices.push(a, c, b, a, d, c);
    } else {
      indices.push(a, b, c, a, c, d);
    }
  };

  for (let z = 1; z < N - 1; z++) {
    for (let y = 1; y < N - 1; y++) {
      for (let x = 1; x < N - 1; x++) {
        const o = x + y * N + z * N2;
        const v0 = field[o];
        const neg0 = v0 < 0;

        // Edge along +X -> quad in YZ plane around (x, y-1..y, z-1..z)
        if (x < N - 1 && (field[o + 1] < 0) !== neg0) {
          emitQuad(
            cellVert[o - N - N2],
            cellVert[o - N2],
            cellVert[o],
            cellVert[o - N],
            !neg0,
          );
        }
        // Edge along +Y -> quad in XZ plane around (x-1..x, y, z-1..z)
        if (y < N - 1 && (field[o + N] < 0) !== neg0) {
          emitQuad(
            cellVert[o - 1 - N2],
            cellVert[o - 1],
            cellVert[o],
            cellVert[o - N2],
            !neg0,
          );
        }
        // Edge along +Z -> quad in XY plane around (x-1..x, y-1..y, z)
        if (z < N - 1 && (field[o + N2] < 0) !== neg0) {
          emitQuad(
            cellVert[o - 1 - N],
            cellVert[o - N],
            cellVert[o],
            cellVert[o - 1],
            !neg0,
          );
        }
      }
    }
  }

  const vertexCount = posList.length / 3;
  const index = vertexCount > 65535 ? new Uint32Array(indices) : new Uint16Array(indices);
  return { position: new Float32Array(posList), normal: new Float32Array(normList), index };
}

export { extractSurfaceNets };
