// Bounding object SDFs (exact in JS for the 3D reaction-diffusion solver and exact in GLSL for the raymarcher).
// Suzanne is loaded from the shared 96^3 baked SDF asset.
const N = 96;
const EXTENT = 1.12;
const CELL = (2 * EXTENT) / N;

const PHI = (1 + Math.sqrt(5)) / 2;

function normalizeList(list) {
  return list.map(([x, y, z]) => {
    const l = Math.hypot(x, y, z);
    return [x / l, y / l, z / l];
  });
}

const DODECA = normalizeList([
  [0, 1, PHI], [0, -1, PHI], [1, PHI, 0], [-1, PHI, 0], [PHI, 0, 1], [PHI, 0, -1],
]);
const ICOSA = normalizeList([
  [1, 1, 1], [1, 1, -1], [1, -1, 1], [-1, 1, 1],
  [0, 1 / PHI, PHI], [0, -1 / PHI, PHI], [1 / PHI, PHI, 0], [-1 / PHI, PHI, 0], [PHI, 0, 1 / PHI], [PHI, 0, -1 / PHI],
]);
const OCTA = normalizeList([[1, 1, 1], [1, 1, -1], [1, -1, 1], [-1, 1, 1]]);

const planes = (faces, r) => (x, y, z, edge) => {
  const k = Math.max(edge, 0.004) * 0.5;
  let top = -Infinity;
  for (let i = 0; i < faces.length; i++) {
    const n = faces[i];
    const d = Math.abs(x * n[0] + y * n[1] + z * n[2]) - r;
    if (d > top) top = d;
  }
  let sum = 0;
  for (let i = 0; i < faces.length; i++) {
    const n = faces[i];
    sum += Math.exp((Math.abs(x * n[0] + y * n[1] + z * n[2]) - r - top) / k);
  }
  return top + k * Math.log(sum);
};

function roundBox(x, y, z, bx, by, bz, r) {
  const qx = Math.abs(x) - bx + r;
  const qy = Math.abs(y) - by + r;
  const qz = Math.abs(z) - bz + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0) - r;
}

function roundCylinder(x, y, z, radius, half, r) {
  const dx = Math.hypot(x, z) - radius + r;
  const dy = Math.abs(y) - half + r;
  return Math.min(Math.max(dx, dy), 0) + Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) - r;
}

function smin(a, b, k) {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

const SHAPES = {
  dodecahedron: (x, y, z, e) => planes(DODECA, 0.76)(x, y, z, e),
  sphere: (x, y, z) => Math.hypot(x, y, z) - 0.88,
  cube: (x, y, z, e) => roundBox(x, y, z, 0.66, 0.66, 0.66, Math.max(e, 0.015)),
  torus: (x, y, z) => Math.hypot(Math.hypot(x, y) - 0.58, z) - 0.34,
  cylinder: (x, y, z, e) => roundCylinder(x, y, z, 0.58, 0.78, Math.max(e, 0.03)),
  bottle: (x, y, z) =>
    smin(
      roundCylinder(x, y + 0.18, z, 0.56, 0.62, 0.14),
      roundCylinder(x, y - 0.60, z, 0.24, 0.30, 0.04),
      0.26,
    ),
  octahedron: (x, y, z, e) => planes(OCTA, 0.64)(x, y, z, e),
  icosahedron: (x, y, z, e) => planes(ICOSA, 0.78)(x, y, z, e),
  suzanne: null,
  skull: null,
};

const SHAPE_LABELS = {
  dodecahedron: "Dodecahedron",
  sphere: "Sphere",
  cube: "Cube",
  torus: "Torus",
  cylinder: "Cylinder",
  bottle: "Amphora",
  octahedron: "Octahedron",
  icosahedron: "Icosahedron",
  suzanne: "Suzanne",
  skull: "Skull",
};

const shapeNames = Object.keys(SHAPES);

function halfToFloat(u) {
  const s = u & 0x8000 ? -1 : 1;
  const e = (u >> 10) & 31;
  const m = u & 1023;
  if (e === 0) return s * m * 5.960464477539063e-8;
  if (e === 31) return s * 1e3;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

function sampleGrid(grid, x, y, z) {
  const fx = Math.min(Math.max((x + EXTENT) / CELL - 0.5, 0), N - 1.001);
  const fy = Math.min(Math.max((y + EXTENT) / CELL - 0.5, 0), N - 1.001);
  const fz = Math.min(Math.max((z + EXTENT) / CELL - 0.5, 0), N - 1.001);
  const ix = fx | 0;
  const iy = fy | 0;
  const iz = fz | 0;
  const tx = fx - ix;
  const ty = fy - iy;
  const tz = fz - iz;
  const o = ix + N * (iy + N * iz);
  const a = grid[o] + (grid[o + 1] - grid[o]) * tx;
  const b = grid[o + N] + (grid[o + N + 1] - grid[o + N]) * tx;
  const c = grid[o + N * N] + (grid[o + N * N + 1] - grid[o + N * N]) * tx;
  const d = grid[o + N * N + N] + (grid[o + N * N + N + 1] - grid[o + N * N + N]) * tx;
  const ab = a + (b - a) * ty;
  const cd = c + (d - c) * ty;
  return ab + (cd - ab) * tz;
}

// Shapes stored as a distance field on the N³ grid, loaded on first use.
const grids = {};
const gridLoads = {};
const SUZANNE_TILT = -0.37;

function bakeGrid(fn) {
  const grid = new Float32Array(N * N * N);
  for (let k = 0, i = 0; k < N; k++) {
    const z = -EXTENT + (k + 0.5) * CELL;
    for (let j = 0; j < N; j++) {
      const y = -EXTENT + (j + 0.5) * CELL;
      for (let l = 0; l < N; l++, i++) grid[i] = fn(-EXTENT + (l + 0.5) * CELL, y, z);
    }
  }
  return grid;
}

async function fetchBuffer(path) {
  const response = await fetch(new URL(path, import.meta.url));
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response.arrayBuffer();
}

const GRID_LOADERS = {
  async suzanne() {
    const raw = Float32Array.from(new Uint16Array(await fetchBuffer("../assets/suzanne-sdf-96.bin")), halfToFloat);
    const c = Math.cos(SUZANNE_TILT);
    const s = Math.sin(SUZANNE_TILT);
    return bakeGrid((x, y, z) => sampleGrid(raw, x, y * c + z * s, -y * s + z * c));
  },
  // Day 25's skull (cranium and jaw fields, metres, 3 mm voxels), scaled to fill the shape's bounds.
  async skull() {
    const buffer = await fetchBuffer("../25/assets/skull.sdf.bin");
    const view = new DataView(buffer);
    const fields = [];
    let o = 8;
    for (let f = 0, count = view.getUint32(4, true); f < count; f++) {
      const nx = view.getUint32(o, true), ny = view.getUint32(o + 4, true), nz = view.getUint32(o + 8, true);
      const origin = [view.getFloat32(o + 12, true), view.getFloat32(o + 16, true), view.getFloat32(o + 20, true)];
      const voxel = view.getFloat32(o + 24, true), min = view.getFloat32(o + 28, true), max = view.getFloat32(o + 32, true);
      o += 36;
      const n = nx * ny * nz;
      const bytes = new Uint8Array(buffer, o, n);
      const sd = new Float32Array(n);
      for (let j = 0; j < n; j++) sd[j] = min + ((max - min) * bytes[j]) / 255;
      o += n + ((4 - (n % 4)) % 4);
      fields.push({ nx, ny, nz, origin, voxel, sd, max });
    }
    const field = ({ nx, ny, nz, origin, voxel, sd, max }, px, py, pz) => {
      const fx = (px - origin[0]) / voxel - 0.5, fy = (py - origin[1]) / voxel - 0.5, fz = (pz - origin[2]) / voxel - 0.5;
      const cx = Math.min(Math.max(fx, 0), nx - 1.001), cy = Math.min(Math.max(fy, 0), ny - 1.001), cz = Math.min(Math.max(fz, 0), nz - 1.001);
      // Outside the grid: its edge value plus the distance to it.
      const out = Math.hypot(fx - cx, fy - cy, fz - cz) * voxel;
      const x = cx | 0, y = cy | 0, z = cz | 0, tx = cx - x, ty = cy - y, tz = cz - z;
      const a = (z * ny + y) * nx + x, b = a + nx * ny;
      const l = (i, j) => sd[i] + (sd[j] - sd[i]) * tx;
      const c0 = l(a, a + 1) + (l(a + nx, a + nx + 1) - l(a, a + 1)) * ty;
      const c1 = l(b, b + 1) + (l(b + nx, b + nx + 1) - l(b, b + 1)) * ty;
      return Math.max(c0 + (c1 - c0) * tz, out > 0 ? max : -1e9) + out;
    };
    // Fitted to the bone itself, not the padded grids.
    const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (const { nx, ny, nz, origin, voxel, sd } of fields)
      for (let z = 0, i = 0; z < nz; z++)
        for (let y = 0; y < ny; y++)
          for (let x = 0; x < nx; x++, i++) {
            if (sd[i] >= 0) continue;
            const p = [origin[0] + (x + 0.5) * voxel, origin[1] + (y + 0.5) * voxel, origin[2] + (z + 0.5) * voxel];
            for (let a = 0; a < 3; a++) {
              lo[a] = Math.min(lo[a], p[a]);
              hi[a] = Math.max(hi[a], p[a]);
            }
          }
    const center = lo.map((v, a) => (v + hi[a]) / 2);
    const scale = 0.86 / Math.max(...hi.map((v, a) => (v - lo[a]) / 2));
    const grid = bakeGrid((x, y, z) => {
      const px = x / scale + center[0], py = y / scale + center[1], pz = z / scale + center[2];
      return Math.min(...fields.map((f) => field(f, px, py, pz))) * scale;
    });
    // Smoothed: the scan's pits and the grid's steps would read as noise through the glass and in the comb's cut.
    return smoothGrid(solidify(grid, 0.02 * scale, { r: 0.008 * scale, depth: 0.04 * scale }), 3);
  },
};

// Fills a shell: space a ball of radius r can't reach from outside becomes inside (cavities and narrow openings).
function solidify(grid, r, open = null) {
  const N2 = N * N;
  const out = new Uint8Array(grid.length);
  const queue = new Int32Array(grid.length);
  let head = 0, tail = 0;
  const push = (i) => {
    out[i] = 1;
    queue[tail++] = i;
  };
  for (let i = 0; i < grid.length; i++) {
    const x = i % N, y = ((i / N) | 0) % N, z = (i / N2) | 0;
    if ((x === 0 || y === 0 || z === 0 || x === N - 1 || y === N - 1 || z === N - 1) && grid[i] > r) push(i);
  }
  const flood = (limit) => {
    while (head < tail) {
      const c = queue[head++];
      const x = c % N, y = ((c / N) | 0) % N, z = (c / N2) | 0;
      for (const [n, ok] of [[c - 1, x > 0], [c + 1, x < N - 1], [c - N, y > 0], [c + N, y < N - 1], [c - N2, z > 0], [c + N2, z < N - 1]])
        if (ok && !out[n] && grid[n] > limit) push(n);
    }
  };
  flood(r);
  // Openings a smaller ball reaches from there, up to a depth, are outside again: eye sockets and nose stay open,
  // the cranium (deep behind its opening) stays filled.
  if (open) {
    const depth = new Int32Array(grid.length).fill(-1);
    for (let i = 0; i < tail; i++) depth[queue[i]] = 0;
    head = 0;
    const steps = Math.round(open.depth / CELL);
    while (head < tail) {
      const c = queue[head++];
      if (depth[c] >= steps) continue;
      const x = c % N, y = ((c / N) | 0) % N, z = (c / N2) | 0;
      for (const [n, ok] of [[c - 1, x > 0], [c + 1, x < N - 1], [c - N, y > 0], [c + N, y < N - 1], [c - N2, z > 0], [c + N2, z < N - 1]])
        if (ok && !out[n] && grid[n] > open.r) {
          depth[n] = depth[c] + 1;
          push(n);
        }
    }
  }
  // Grow back over the band the ball couldn't enter, toward the surface.
  for (let layer = 0; layer < Math.ceil(r / CELL) + 1; layer++) {
    const front = [];
    for (let c = 0; c < grid.length; c++) {
      if (out[c] || grid[c] <= 0) continue;
      const x = c % N, y = ((c / N) | 0) % N, z = (c / N2) | 0;
      if ((x > 0 && out[c - 1]) || (x < N - 1 && out[c + 1]) || (y > 0 && out[c - N]) || (y < N - 1 && out[c + N]) || (z > 0 && out[c - N2]) || (z < N - 1 && out[c + N2])) front.push(c);
    }
    for (const c of front) out[c] = 1;
  }
  const solid = new Float32Array(grid.length);
  for (let i = 0; i < grid.length; i++) solid[i] = out[i] ? grid[i] : -Math.abs(grid[i]) - CELL * 0.5;
  return solid;
}

// Box-blurs a distance field (radius 1, `passes` times), rounding small features off.
function smoothGrid(grid, passes) {
  const N2 = N * N;
  let a = grid;
  let b = new Float32Array(grid.length);
  for (let p = 0; p < passes; p++)
    for (const st of [1, N, N2]) {
      for (let i = 0; i < a.length; i++) {
        const c = ((i / st) | 0) % N;
        b[i] = (a[c > 0 ? i - st : i] + a[i] + a[c < N - 1 ? i + st : i]) / 3;
      }
      [a, b] = [b, a];
    }
  return a;
}

function loadGrid(name) {
  if (!GRID_LOADERS[name]) return Promise.resolve(null);
  // A failed load isn't cached, so the next build tries again.
  gridLoads[name] ??= GRID_LOADERS[name]().then(
    (g) => (grids[name] = g),
    (e) => {
      delete gridLoads[name];
      throw e;
    },
  );
  return gridLoads[name];
}

function getGrid(name) {
  return grids[name] ?? null;
}

function evaluateShape(name, x, y, z, edge = 0.03) {
  const fn = SHAPES[name];
  if (fn) return fn(x, y, z, edge);
  if (grids[name]) return sampleGrid(grids[name], x, y, z);
  return Math.hypot(x, y, z) - 0.88;
}

// Compute the lowest Y inside the shape so it rests squarely on the plinth.
function computeShapeMinY(name, edge = 0.03) {
  let minY = EXTENT;
  const step = 0.035;
  for (let z = -EXTENT; z <= EXTENT; z += step) {
    for (let y = -EXTENT; y <= EXTENT; y += step) {
      if (y >= minY) continue;
      for (let x = -EXTENT; x <= EXTENT; x += step) {
        if (evaluateShape(name, x, y, z, edge) < 0) {
          minY = y;
          break;
        }
      }
    }
  }
  return minY - step * 0.5;
}

const glslVec3s = (list) =>
  `vec3[${list.length}](${list.map((n) => `vec3(${n.map((v) => v.toFixed(7)).join(", ")})`).join(", ")})`;

const sdfGLSL = /* glsl */ `
uniform sampler3D tShapeSdf;
uniform int shapeId;
uniform float shapeEdge;
const float SDF_INV = ${(0.5 / EXTENT).toFixed(6)};
const float SDF_CELL = ${CELL.toFixed(6)};
const float SDF_BOX = ${(EXTENT - CELL).toFixed(4)};
const vec3 SDF_OCTA[${OCTA.length}] = ${glslVec3s(OCTA)};
const vec3 SDF_DODECA[${DODECA.length}] = ${glslVec3s(DODECA)};
const vec3 SDF_ICOSA[${ICOSA.length}] = ${glslVec3s(ICOSA)};

float sdfRoundBox(vec3 p, vec3 b, float r) {
  vec3 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - r;
}
float sdfRoundCylinder(vec3 p, float radius, float hh, float r) {
  vec2 d = vec2(length(p.xz) - radius + r, abs(p.y) - hh + r);
  return min(max(d.x, d.y), 0.0) + length(max(d, 0.0)) - r;
}
float shapeSdf(vec3 p) {
  float e = max(shapeEdge, 0.004);
  float k = e * 0.5;
  if (shapeId == ${shapeNames.indexOf("dodecahedron")}) {
    float top = -1e3, sum = 0.0;
    for (int i = 0; i < ${DODECA.length}; i++) top = max(top, abs(dot(p, SDF_DODECA[i])) - 0.76);
    for (int i = 0; i < ${DODECA.length}; i++) sum += exp((abs(dot(p, SDF_DODECA[i])) - 0.76 - top) / k);
    return top + k * log(sum);
  }
  if (shapeId == ${shapeNames.indexOf("sphere")}) return length(p) - 0.88;
  if (shapeId == ${shapeNames.indexOf("cube")}) return sdfRoundBox(p, vec3(0.66), max(e, 0.015));
  if (shapeId == ${shapeNames.indexOf("torus")}) return length(vec2(length(p.xy) - 0.58, p.z)) - 0.34;
  if (shapeId == ${shapeNames.indexOf("cylinder")}) return sdfRoundCylinder(p, 0.58, 0.78, max(e, 0.03));
  if (shapeId == ${shapeNames.indexOf("bottle")}) {
    float a = sdfRoundCylinder(p + vec3(0.0, 0.18, 0.0), 0.56, 0.62, 0.14);
    float b = sdfRoundCylinder(p - vec3(0.0, 0.60, 0.0), 0.24, 0.30, 0.04);
    float h = max(0.26 - abs(a - b), 0.0) / 0.26;
    return min(a, b) - h * h * 0.26 * 0.25;
  }
  if (shapeId == ${shapeNames.indexOf("octahedron")}) {
    float top = -1e3, sum = 0.0;
    for (int i = 0; i < ${OCTA.length}; i++) top = max(top, abs(dot(p, SDF_OCTA[i])) - 0.64);
    for (int i = 0; i < ${OCTA.length}; i++) sum += exp((abs(dot(p, SDF_OCTA[i])) - 0.64 - top) / k);
    return top + k * log(sum);
  }
  if (shapeId == ${shapeNames.indexOf("icosahedron")}) {
    float top = -1e3, sum = 0.0;
    for (int i = 0; i < ${ICOSA.length}; i++) top = max(top, abs(dot(p, SDF_ICOSA[i])) - 0.78);
    for (int i = 0; i < ${ICOSA.length}; i++) sum += exp((abs(dot(p, SDF_ICOSA[i])) - 0.78 - top) / k);
    return top + k * log(sum);
  }
  float beyond = length(max(abs(p) - SDF_BOX, 0.0));
  // Past the grid: its edge value plus the distance to it, so the field stays continuous.
  return textureLod(tShapeSdf, clamp(p, -SDF_BOX, SDF_BOX) * SDF_INV + 0.5, 0.0).r + beyond;
}
vec3 shapeNormal(vec3 p) {
  // Grid shapes: a step of a few cells, since within one cell the interpolated field is nearly flat (facets).
  vec2 e = vec2(shapeId >= ${shapeNames.indexOf("suzanne")} ? SDF_CELL * 2.0 : 0.002, 0.0);
  return normalize(vec3(
    shapeSdf(p + e.xyy) - shapeSdf(p - e.xyy),
    shapeSdf(p + e.yxy) - shapeSdf(p - e.yxy),
    shapeSdf(p + e.yyx) - shapeSdf(p - e.yyx)
  ));
}
`;

export {
  N,
  EXTENT,
  CELL,
  shapeNames,
  SHAPE_LABELS,
  sdfGLSL,
  loadGrid,
  getGrid,
  evaluateShape,
  computeShapeMinY,
};
