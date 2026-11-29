// Generates striking 2D HDR nebula backdrop snapshots using 3D Navier-Stokes fluid simulations
// (modules/fumes/SmokeGrid.js) with 6 distinct stirring morphologies, 3 mixed glowing dye colors,
// advected black-ink absorbing dust lanes (tDye.a), and Magma-grade multi-octave volumetric
// raymarching + 2x2 Bayer box resolve.
//
// Generates snapshot #0 synchronously for instant startup, then keeps generating fresh,
// uniquely seeded nebulas continuously in the background (1 fluid step per frame via
// stepBackground()) into a bounded rolling GPU pool (16 snapshots, zero memory growth).
import {
  RawShaderMaterial,
  GLSL3,
  OrthographicCamera,
  Vector2,
  Vector3,
  Color,
  LinearFilter,
  ClampToEdgeWrapping,
  RepeatWrapping,
  RGBAFormat,
  Data3DTexture,
  UnsignedByteType,
} from "three";
import { SmokeGrid, gridGLSL, passHeader, maccormackGLSL, vertexShader, quad, target } from "modules/fumes/SmokeGrid.js";

const MAX_POOL = 16;

// 40 x 40 x 40 3D fluid grid (z-slices tiled 8x5 in a 320x200 atlas), spanning [-3.2, 3.2]^3
const GRID = {
  nx: 40,
  ny: 40,
  nz: 40,
  tx: 8,
  ty: 5,
  cell: 6.4 / 40,
  lo: new Vector3(-3.2, -3.2, -3.2),
};

// Exact 64^3 tileable 3D smoke noise from Day 23 (Magma):
// R = warped 4-octave billows, G = finer 3-octave wisps, BA = smooth low-freq warp offsets
function makeSmokeTexture(n = 64) {
  const lattice = (period, seed) => {
    const v = new Float32Array(period ** 3);
    let s = seed;
    for (let i = 0; i < v.length; i++) {
      s = (s * 1664525 + 1013904223) >>> 0;
      v[i] = s / 4294967296;
    }
    return (x, y, z) => {
      const fx = x * period, fy = y * period, fz = z * period;
      const ix = Math.floor(fx), iy = Math.floor(fy), iz = Math.floor(fz);
      const tx = fx - ix, ty = fy - iy, tz = fz - iz;
      const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty), sz = tz * tz * (3 - 2 * tz);
      const at = (a, b, c) =>
        v[
          ((((c % period) + period) % period) * period + (((b % period) + period) % period)) * period +
            (((a % period) + period) % period)
        ];
      const l = (a, b, t) => a + (b - a) * t;
      return l(
        l(l(at(ix, iy, iz), at(ix + 1, iy, iz), sx), l(at(ix, iy + 1, iz), at(ix + 1, iy + 1, iz), sx), sy),
        l(l(at(ix, iy, iz + 1), at(ix + 1, iy, iz + 1), sx), l(at(ix, iy + 1, iz + 1), at(ix + 1, iy + 1, iz + 1), sx), sy),
        sz,
      );
    };
  };
  const octaves = [4, 8, 16, 32].map((p, i) => lattice(p, 17 + i * 31));
  const fine = [8, 16, 32].map((p, i) => lattice(p, 101 + i * 13));
  const warpA = lattice(4, 7);
  const warpB = lattice(4, 9);
  const fbm = (fns, x, y, z) => {
    let a = 0.5, s = 0, w = 0;
    for (const f of fns) {
      s += a * f(x, y, z);
      w += a;
      a *= 0.5;
    }
    return s / w;
  };
  const data = new Uint8Array(n * n * n * 4);
  for (let k = 0, i = 0; k < n; k++) {
    for (let j = 0; j < n; j++) {
      for (let h = 0; h < n; h++, i += 4) {
        const x = h / n, y = j / n, z = k / n;
        const wa = warpA(x, y, z) - 0.5;
        const wb = warpB(x, y, z) - 0.5;
        const r = fbm(octaves, x + wa * 0.25, y + wb * 0.25, z - wa * 0.2);
        const g = fbm(fine, x - wb * 0.15, y + wa * 0.15, z);
        data[i] = Math.round(r * 255);
        data[i + 1] = Math.round(g * 255);
        data[i + 2] = Math.round((wa + 0.5) * 255);
        data[i + 3] = Math.round((wb + 0.5) * 255);
      }
    }
  }
  const texture = new Data3DTexture(data, n, n, n);
  texture.format = RGBAFormat;
  texture.type = UnsignedByteType;
  texture.minFilter = texture.magFilter = LinearFilter;
  texture.wrapS = texture.wrapT = texture.wrapR = RepeatWrapping;
  texture.needsUpdate = true;
  return texture;
}

// 6 proven, balanced, non-muddy astrophotography palettes & interior-swirling morphologies
// (retired wall-slamming mode 1 & ceiling-slamming mode 4; all 6 now use clean interior flows)
const BASE_RECIPES = [
  {
    name: "Orion M42 Trapezium",
    stirMode: 0,
    seed: 1.2,
    steps: 35,
    vorticity: 14.5,
    stirGain: 23.5,
    inkStrength: 1.15,
    skyOffset: new Vector2(-0.16, 0.09),
    colA: new Color(1.42, 0.16, 0.28),   // H-alpha crimson-rose
    colB: new Color(0.10, 0.62, 1.22),   // OIII electric cyan-blue
    colC: new Color(0.32, 0.18, 1.12),   // royal indigo-violet
    lightA: new Vector3(-0.35, -0.22, 0.35),
    lightB: new Vector3(1.10, 0.15, 0.25),
    lightColA: new Color(1.85, 0.92, 1.02),
    lightColB: new Color(0.24, 0.98, 1.82),
    keyDir: new Vector3(-0.30, 0.86, 0.42).normalize(),
    keyCol: new Color(0.58, 0.78, 1.06),
    camPos: new Vector3(0.0, 0.08, 4.65),
  },
  {
    name: "Pleiades Blue & Gold",
    stirMode: 5,
    seed: 13.7,
    steps: 36,
    vorticity: 15.0,
    stirGain: 24.5,
    inkStrength: 1.18,
    skyOffset: new Vector2(0.18, 0.09),
    colA: new Color(0.12, 0.62, 1.42),   // Pleiades sapphire-cyan
    colB: new Color(0.72, 0.84, 1.12),   // icy silver-blue wisps
    colC: new Color(1.42, 0.76, 0.16),   // clean bright gold
    lightA: new Vector3(-0.78, -0.15, 0.45),
    lightB: new Vector3(0.95, 0.35, 0.25),
    lightColA: new Color(0.52, 1.42, 2.15),
    lightColB: new Color(1.85, 1.28, 0.42),
    keyDir: new Vector3(0.38, 0.84, 0.38).normalize(),
    keyCol: new Color(0.60, 0.82, 1.08),
    camPos: new Vector3(-0.08, 0.05, 4.6),
  },
  {
    name: "Veil Supernova Remnant",
    stirMode: 2,
    seed: 5.4,
    steps: 36,
    vorticity: 14.0,
    stirGain: 22.5,
    inkStrength: 1.10,
    skyOffset: new Vector2(-0.18, -0.11),
    colA: new Color(0.06, 0.98, 1.18),   // OIII turquoise-cyan
    colB: new Color(1.45, 0.18, 0.24),   // H-alpha crimson-rose
    colC: new Color(0.24, 0.42, 1.24),   // deep cobalt filaments
    lightA: new Vector3(-0.85, 0.32, 0.35),
    lightB: new Vector3(0.95, -0.32, 0.25),
    lightColA: new Color(0.32, 1.62, 1.92),
    lightColB: new Color(1.85, 0.52, 0.36),
    keyDir: new Vector3(-0.22, 0.88, 0.42).normalize(),
    keyCol: new Color(0.60, 0.84, 1.08),
    camPos: new Vector3(-0.08, 0.06, 4.55),
  },
  {
    name: "Lagoon & Trifid Core",
    stirMode: 3,
    seed: 7.8,
    steps: 38,
    vorticity: 15.8,
    stirGain: 25.5,
    inkStrength: 1.20,
    skyOffset: new Vector2(0.19, 0.11),
    colA: new Color(1.42, 0.14, 0.64),   // vivid magenta-rose
    colB: new Color(0.10, 0.62, 1.32),   // electric reflection blue
    colC: new Color(1.38, 0.72, 0.18),   // sunlit gold core
    lightA: new Vector3(0.12, 0.05, 0.45),
    lightB: new Vector3(-1.05, 0.42, 0.15),
    lightColA: new Color(1.88, 0.68, 1.48),
    lightColB: new Color(0.24, 0.98, 1.92),
    keyDir: new Vector3(0.32, 0.82, 0.48).normalize(),
    keyCol: new Color(0.68, 0.76, 1.04),
    camPos: new Vector3(0.08, 0.10, 4.65),
  },
  {
    name: "Rosette Azure & Rose",
    stirMode: 1,
    seed: 19.3,
    steps: 36,
    vorticity: 14.8,
    stirGain: 24.0,
    inkStrength: 1.12,
    skyOffset: new Vector2(-0.15, -0.12),
    colA: new Color(0.14, 0.78, 1.38),   // luminous azure-cyan
    colB: new Color(1.38, 0.22, 0.54),   // electric rose-pink
    colC: new Color(0.36, 0.22, 1.22),   // deep amethyst-violet
    lightA: new Vector3(0.65, -0.18, 0.40),
    lightB: new Vector3(-0.85, 0.35, 0.25),
    lightColA: new Color(0.42, 1.45, 2.10),
    lightColB: new Color(1.85, 0.65, 1.15),
    keyDir: new Vector3(0.26, 0.86, 0.44).normalize(),
    keyCol: new Color(0.66, 0.82, 1.08),
    camPos: new Vector3(0.08, -0.06, 4.6),
  },
  {
    name: "Cygnus Emerald & Sapphire",
    stirMode: 4,
    seed: 24.1,
    steps: 35,
    vorticity: 14.5,
    stirGain: 23.5,
    inkStrength: 1.15,
    skyOffset: new Vector2(0.17, -0.10),
    colA: new Color(0.08, 1.05, 0.86),   // bioluminescent emerald-cyan
    colB: new Color(0.18, 0.52, 1.38),   // deep electric sapphire
    colC: new Color(1.35, 0.86, 0.24),   // bright starlight gold
    lightA: new Vector3(-0.68, 0.28, 0.42),
    lightB: new Vector3(0.88, -0.25, 0.28),
    lightColA: new Color(0.32, 1.68, 1.42),
    lightColB: new Color(0.45, 0.96, 1.98),
    keyDir: new Vector3(-0.28, 0.85, 0.44).normalize(),
    keyCol: new Color(0.64, 0.90, 1.04),
    camPos: new Vector3(-0.06, 0.06, 4.6),
  },
];

// Build recipe #genIdx: cycles through curated non-muddy palettes paired with fresh seeds,
// clean color-pair swaps (no arbitrary HSL shifts into brown/olive), and balanced framing.
function makeRecipe(genIdx) {
  const base = BASE_RECIPES[genIdx % BASE_RECIPES.length];
  const cycle = Math.floor(genIdx / BASE_RECIPES.length);
  if (cycle === 0) return base;

  // Pick a second curated palette to cross-breed colors cleanly without ever drifting into brown
  const pal = BASE_RECIPES[(genIdx + cycle) % BASE_RECIPES.length];
  const ang = genIdx * 2.39996;
  return {
    ...base,
    name: `${base.name} #${cycle + 1}`,
    seed: base.seed + cycle * 4.73 + (genIdx % 7) * 0.61,
    steps: 33 + ((genIdx * 3) % 6),
    vorticity: base.vorticity + ((genIdx % 3) - 1) * 1.1,
    stirGain: base.stirGain + ((genIdx % 3) - 1) * 1.6,
    inkStrength: 1.02 + ((genIdx * 3) % 5) * 0.065,
    skyOffset: new Vector2(Math.cos(ang) * 0.19, Math.sin(ang) * 0.12),
    colA: pal.colA.clone(),
    colB: pal.colB.clone(),
    colC: pal.colC.clone(),
    lightColA: pal.lightColA.clone(),
    lightColB: pal.lightColB.clone(),
    keyCol: pal.keyCol.clone(),
    camPos: new Vector3(Math.sin(ang) * 0.16, Math.cos(ang) * 0.10, 4.52 + (genIdx % 3) * 0.10),
  };
}

const STIRRER_GLSL = /* glsl */ `
void evalStirrers(int mode, float uPhase, float uSeed, vec3 p,
                  out vec3 s1, out vec3 s2, out vec3 s3,
                  out vec3 v1, out vec3 v2, out vec3 v3,
                  out vec3 d1, out vec3 d2,
                  out float rScale) {
  float t = uPhase * 6.8 + uSeed * 1.3;
  rScale = 0.80;
  if (mode == 0) {
    float u = (uPhase - 0.5) * 2.2;
    s1 = vec3(-1.55 + u * 0.75, -0.80 + sin(t) * 0.55, cos(t * 0.9) * 0.60);
    s2 = vec3(0.05 + cos(t * 0.8) * 0.85, 0.10 + sin(t * 1.1) * 0.75, sin(t * 0.8) * 0.60);
    s3 = vec3(1.55 - u * 0.55, 0.80 + cos(t * 1.2) * 0.55, -cos(t) * 0.60);
    v1 = normalize(vec3(0.85, 0.65, 0.30 * sin(t)));
    v2 = normalize(vec3(0.65, 0.55 + 0.40 * cos(t), -0.35 * sin(t)));
    v3 = normalize(vec3(0.45, 0.85, -0.25 * cos(t)));
    d1 = vec3(-0.45 + sin(t * 0.9) * 0.75, 0.25 + cos(t * 0.7) * 0.55, 0.65);
    d2 = vec3(0.85 - uPhase * 0.95, -0.45 + sin(t * 1.1) * 0.50, 0.45);
  } else if (mode == 1) {
    // Rosette mirrored sweeping burst (interior-contained like mode 5, sweeping right-to-left)
    s1 = vec3(1.25 - uPhase * 0.65, 0.22 + sin(t) * 0.42, 0.25 * cos(t));
    s2 = vec3(0.35 - uPhase * 1.25, -0.42 + cos(t * 1.15) * 0.48, -0.35 * sin(t));
    s3 = vec3(-0.45 - uPhase * 0.95, 0.55 + sin(t * 0.9) * 0.50, 0.35 * cos(t));
    v1 = normalize(vec3(-0.92, -0.35 + 0.35 * sin(t), 0.25));
    v2 = normalize(vec3(-0.96, 0.25 * cos(t), -0.30));
    v3 = normalize(vec3(-0.82, 0.42, 0.28));
    d1 = vec3(0.30 - uPhase * 0.95, -0.08 + sin(t * 1.1) * 0.48, 0.58);
    d2 = vec3(-0.55 + uPhase * 0.40, 0.28 + cos(t * 0.9) * 0.45, 0.50);
  } else if (mode == 2) {
    float rad = 1.10 + uPhase * 0.85;
    s1 = vec3(cos(t) * rad * 1.22, sin(t) * rad * 0.80, sin(t * 1.3) * 0.50);
    s2 = vec3(cos(t + 2.094) * rad * 1.22, sin(t + 2.094) * rad * 0.80, cos(t * 1.1) * 0.50);
    s3 = vec3(cos(t + 4.188) * rad * 1.22, sin(t + 4.188) * rad * 0.80, -sin(t * 0.9) * 0.50);
    v1 = normalize(s1 * 0.80 + vec3(-s1.y, s1.x, 0.25) * 0.75);
    v2 = normalize(s2 * 0.80 + vec3(-s2.y, s2.x, -0.25) * 0.75);
    v3 = normalize(s3 * 0.80 + vec3(-s3.y, s3.x, 0.25) * 0.75);
    d1 = vec3(cos(t * 0.7 + 1.0) * 0.85, sin(t * 0.7 + 1.0) * 0.65, 0.70);
    d2 = vec3(-cos(t * 0.6) * 0.95, -sin(t * 0.6) * 0.55, 0.45);
    rScale = 0.88;
  } else if (mode == 3) {
    float a1 = t * 1.35;
    s1 = vec3(cos(a1) * 1.48, sin(a1) * 1.00, sin(a1 * 0.7) * 0.50);
    s2 = vec3(cos(a1 + 3.14159) * 1.48, sin(a1 + 3.14159) * 1.00, -sin(a1 * 0.7) * 0.50);
    s3 = vec3(cos(-a1 * 0.7) * 0.70, sin(-a1 * 0.7) * 0.55, cos(a1) * 0.55);
    v1 = normalize(vec3(-s1.y * 1.25, s1.x * 0.95, 0.30 * cos(a1)) + s1 * 0.20);
    v2 = normalize(vec3(-s2.y * 1.25, s2.x * 0.95, -0.30 * cos(a1)) + s2 * 0.20);
    v3 = normalize(vec3(-s3.y, s3.x, 0.35));
    d1 = vec3(cos(a1 + 1.57) * 1.05, sin(a1 + 1.57) * 0.75, 0.60);
    d2 = vec3(cos(a1 + 4.71) * 0.85, sin(a1 + 4.71) * 0.65, 0.50);
  } else if (mode == 4) {
    // Cygnus twin curved crescent arcs (sweeping interior counter-vortices, never hitting the ceiling)
    float a2 = t * 1.15;
    s1 = vec3(-1.15 + cos(a2) * 0.55, sin(a2) * 0.72, cos(a2 * 0.8) * 0.45);
    s2 = vec3(1.15 - cos(a2) * 0.55, -sin(a2) * 0.72, -cos(a2 * 0.8) * 0.45);
    s3 = vec3(sin(a2 * 0.9) * 0.65, cos(a2 * 1.1) * 0.55, sin(a2) * 0.45);
    v1 = normalize(vec3(0.45 - sin(a2) * 0.65, cos(a2) * 0.85, 0.25));
    v2 = normalize(vec3(-0.45 + sin(a2) * 0.65, -cos(a2) * 0.85, -0.25));
    v3 = normalize(vec3(cos(a2), -sin(a2) * 0.65, 0.30));
    d1 = vec3(-0.25 + sin(a2 * 0.7) * 0.55, 0.25 * cos(a2), 0.58);
    d2 = vec3(0.35 - cos(a2 * 0.8) * 0.55, -0.30 * sin(a2), 0.52);
  } else {
    s1 = vec3(-1.35 + uPhase * 0.65, -0.25 + sin(t) * 0.45, 0.25 * cos(t));
    s2 = vec3(-0.40 + uPhase * 1.55, 0.45 + cos(t * 1.2) * 0.55, -0.40 * sin(t));
    s3 = vec3(0.50 + uPhase * 1.25, -0.60 + sin(t * 0.9) * 0.65, 0.40 * cos(t));
    v1 = normalize(vec3(0.95, 0.40 + 0.35 * sin(t), 0.25));
    v2 = normalize(vec3(1.0, 0.20 * cos(t), -0.35));
    v3 = normalize(vec3(0.85, -0.45, 0.30));
    d1 = vec3(-0.35 + uPhase * 1.15, 0.05 + sin(t * 1.1) * 0.55, 0.65);
    d2 = vec3(0.65 - uPhase * 0.45, -0.30 + cos(t * 0.9) * 0.55, 0.55);
  }
}
`;

export function precalculateNebulas(renderer, initialId = 0) {
  const smokeTex = makeSmokeTexture(64);
  const chunk = gridGLSL(GRID);
  const header = passHeader(chunk);

  const obstacle = {
    fragmentShader: /* glsl */ `
      ${header}
      void main() {
        fragColor = vec4(0.0, 0.0, 0.0, 1.0);
      }
    `,
  };

  const forces = {
    uniforms: {
      uPhase: { value: 0 },
      uSeed: { value: 1.0 },
      uStirMode: { value: 0 },
      uStirGain: { value: 24.0 },
      uSmoke: { value: smokeTex },
    },
    fragmentShader: /* glsl */ `
      ${header}
      uniform sampler2D tState;
      uniform sampler2D tAdvected;
      uniform sampler2D tSolid;
      uniform highp sampler3D uSmoke;
      uniform float dt;
      uniform float uPhase;
      uniform float uSeed;
      uniform int uStirMode;
      uniform float uStirGain;
      ${STIRRER_GLSL}

      void main() {
        ivec2 px = ivec2(gl_FragCoord.xy);
        ivec3 c = cellOf(px);
        vec3 g = vec3(c) + 0.5;
        vec4 s = texelFetch(tState, px, 0);
        vec4 a = texelFetch(tAdvected, px, 0);
        ${maccormackGLSL}

        vec3 p = cellPos(c);
        vec3 vel = a.xyz * exp(-dt * 0.17);
        float dens = max(d, 0.0) * exp(-dt * 0.11);

        vec3 s1, s2, s3, v1, v2, v3, d1, d2;
        float rScale;
        evalStirrers(uStirMode, uPhase, uSeed, p, s1, s2, s3, v1, v2, v3, d1, d2, rScale);

        float w1 = exp(-dot(p - s1, p - s1) * rScale);
        float w2 = exp(-dot(p - s2, p - s2) * rScale);
        float w3 = exp(-dot(p - s3, p - s3) * (rScale * 1.15));
        float wd1 = exp(-dot(p - d1, p - d1) * (rScale * 1.55));
        float wd2 = exp(-dot(p - d2, p - d2) * (rScale * 1.65));

        float stirEnv = smoothstep(1.0, 0.04, uPhase);
        vec3 vd1 = normalize(cross(p - d1, vec3(0.2, 0.85, 0.45)) + vec3(0.01));
        vec3 vd2 = normalize(cross(p - d2, vec3(-0.3, -0.75, 0.55)) + vec3(0.01));
        vel += (v1 * w1 + v2 * w2 + v3 * w3 + vd1 * wd1 * 0.85 + vd2 * wd2 * 0.85) * uStirGain * dt * stirEnv;

        // Multi-scale turbulent eddies for intricate lacy folding
        vec3 turb1 = texture(uSmoke, p * 0.18 + vec3(uSeed * 0.13, uPhase * 0.55, uSeed * 0.21)).gba - 0.5;
        vec3 turb2 = texture(uSmoke, p * 0.42 - vec3(uPhase * 0.38, uSeed * 0.17, 0.0)).gba - 0.5;
        vec3 turb = turb1 * 0.72 + turb2 * 0.45;
        vel += turb * 13.5 * dt * stirEnv * (0.25 + 0.75 * min(dens, 1.0));

        float emitEnv = smoothstep(0.64, 0.04, uPhase);
        if (emitEnv > 0.001) {
          float spot = texture(uSmoke, p * 0.28 + vec3(uSeed * 0.19, uPhase * 0.25, 0.0)).r;
          float flare = texture(uSmoke, p * 0.20 + vec3(uPhase * 0.35, 0.0, uSeed * 0.17)).g;
          float pat = 0.22 + 2.8 * smoothstep(0.40, 0.62, spot) * smoothstep(0.36, 0.58, flare);
          float e = (w1 + w2 + w3 + (wd1 + wd2) * 0.85) * pat * 6.4 * emitEnv;
          dens += e * dt;
          vel += dt * e * (turb * 2.8);
        }

        float boxFade = smoothstep(3.18, 2.72, max(max(abs(p.x), abs(p.y)), abs(p.z)));
        fragColor = vec4(vel * boxFade, clamp(dens * boxFade, 0.0, 3.2));
      }
    `,
  };

  const carry = {
    uniforms: {
      heal: { value: 0.035 },
    },
    fragmentShader: /* glsl */ `
      ${header}
      uniform sampler2D tState;
      uniform sampler2D tCarry;
      uniform float dt;
      uniform float heal;

      void main() {
        ivec2 px = ivec2(gl_FragCoord.xy);
        ivec3 c = cellOf(px);
        vec4 s = texelFetch(tState, px, 0);
        vec3 v = s.xyz;
        vec3 g = vec3(c) + 0.5 - dt * v / H;
        float outside = smoothstep(0.0, 1.0, max(max(-g.x, g.x - GRID.x), max(max(-g.y, g.y - GRID.y), max(-g.z, g.z - GRID.z))));
        vec3 o = sampleGrid(tCarry, g).xyz * (1.0 - outside);
        o = (o - v * dt) * exp(-dt * heal);
        fragColor = vec4(o * min(1.0, 1.45 / max(length(o), 1e-4)), s.w);
      }
    `,
  };

  const sim = new SmokeGrid({
    grid: GRID,
    header,
    obstacle,
    forces,
    carry,
    jacobi: 7,
    vorticity: 14.5,
  });

  const AW = GRID.nx * GRID.tx;
  const AH = GRID.ny * GRID.ty;
  const dyes = [target(LinearFilter, AW, AH), target(LinearFilter, AW, AH)];
  const dyeMat = new RawShaderMaterial({
    glslVersion: GLSL3,
    vertexShader,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tState: { value: null },
      tDye: { value: null },
      uSmoke: { value: smokeTex },
      dt: sim.dt,
      uPhase: { value: 0 },
      uSeed: { value: 1.0 },
      uStirMode: { value: 0 },
      uInkStrength: { value: 1.2 },
      uColA: { value: new Color() },
      uColB: { value: new Color() },
      uColC: { value: new Color() },
    },
    fragmentShader: /* glsl */ `
      ${header}
      uniform sampler2D tState;
      uniform sampler2D tDye;
      uniform highp sampler3D uSmoke;
      uniform float dt;
      uniform float uPhase;
      uniform float uSeed;
      uniform int uStirMode;
      uniform float uInkStrength;
      uniform vec3 uColA;
      uniform vec3 uColB;
      uniform vec3 uColC;
      ${STIRRER_GLSL}

      void main() {
        ivec2 px = ivec2(gl_FragCoord.xy);
        ivec3 c = cellOf(px);
        vec4 s = texelFetch(tState, px, 0);
        vec3 g = vec3(c) + 0.5 - dt * s.xyz / H;
        vec4 carried = sampleGrid(tDye, g);

        vec3 p = cellPos(c);
        float emitEnv = smoothstep(0.64, 0.04, uPhase);
        if (emitEnv > 0.001) {
          vec3 s1, s2, s3, v1, v2, v3, d1, d2;
          float rScale;
          evalStirrers(uStirMode, uPhase, uSeed, p, s1, s2, s3, v1, v2, v3, d1, d2, rScale);

          float w1 = exp(-dot(p - s1, p - s1) * rScale);
          float w2 = exp(-dot(p - s2, p - s2) * rScale);
          float w3 = exp(-dot(p - s3, p - s3) * (rScale * 1.15));
          float wSum = w1 + w2 + w3;
          if (wSum > 0.02) {
            vec3 inj = (uColA * w1 + uColB * w2 + uColC * w3) / wSum;
            float hasCol = dot(carried.rgb, vec3(1.0));
            float blend = clamp(wSum * 0.58 * emitEnv, 0.0, 0.85);
            carried.rgb = hasCol < 0.02 ? inj : mix(carried.rgb, inj, blend);
          }

          float wd1 = exp(-dot(p - d1, p - d1) * (rScale * 1.65));
          float wd2 = exp(-dot(p - d2, p - d2) * (rScale * 1.75));
          float clump = smoothstep(0.32, 0.65, texture(uSmoke, p * 0.34 + vec3(uSeed * 0.27, 0.0, uPhase * 0.3)).r);
          float inkInj = (wd1 + wd2) * clump * uInkStrength * 0.85 * emitEnv;
          carried.a = clamp(carried.a + inkInj, 0.0, 1.0);
        }
        fragColor = carried;
      }
    `,
  });

  const SNAP_W = 896;
  const SNAP_H = 504;
  const rawRT = target(LinearFilter, SNAP_W, SNAP_H, RGBAFormat);
  const snapshotMat = new RawShaderMaterial({
    glslVersion: GLSL3,
    vertexShader,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tCarry: { value: null },
      tDye: { value: null },
      uSmoke: { value: smokeTex },
      uSize: { value: [SNAP_W, SNAP_H] },
      uCamPos: { value: new Vector3(0, 0.1, 4.6) },
      uLightA: { value: new Vector3() },
      uLightB: { value: new Vector3() },
      uLightColA: { value: new Color() },
      uLightColB: { value: new Color() },
      uKeyDir: { value: new Vector3(-0.3, 0.85, 0.42).normalize() },
      uKeyCol: { value: new Color(0.92, 0.96, 1.04) },
      uSeed: { value: 1.0 },
    },
    fragmentShader: /* glsl */ `
      ${header}
      uniform sampler2D tCarry;
      uniform sampler2D tDye;
      uniform highp sampler3D uSmoke;
      uniform vec2 uSize;
      uniform vec3 uCamPos;
      uniform vec3 uLightA;
      uniform vec3 uLightB;
      uniform vec3 uLightColA;
      uniform vec3 uLightColB;
      uniform vec3 uKeyDir;
      uniform vec3 uKeyCol;
      uniform float uSeed;

      float simWeight(vec3 g) {
        vec3 e = min(g, GRID - g);
        return smoothstep(1.2, 5.8, min(min(e.x, e.y), e.z));
      }

      // Multi-octave flow-carried billow puffs + dual-frequency curling lacy filaments + black-ink mask
      void sampleCloud(vec3 p, out float puff, out float wisp, out float e, out vec3 sc, out vec3 dye, out float ink) {
        vec3 g = (p - LO) / H;
        float w = simWeight(g);
        puff = 0.0;
        wisp = 0.0;
        e = 0.0;
        sc = vec3(0.0);
        dye = vec3(0.5);
        ink = 0.0;
        if (w <= 0.001) return;

        vec4 carried = sampleGrid(tCarry, g) * w;
        vec3 offset = carried.xyz;
        e = carried.w;
        if (e < 0.008) return;

        vec4 dyeS = sampleGrid(tDye, g);
        dye = dot(dyeS.rgb, vec3(1.0)) > 0.02 ? dyeS.rgb : vec3(0.5);

        vec3 pc = (p + offset * 0.78) * 0.165 + vec3(uSeed * 0.17, uSeed * 0.09, uSeed * 0.23);
        sc = pc;
        vec4 pb = texture(uSmoke, pc);
        vec4 pf = texture(uSmoke, pc * (0.47 / 0.16) + (pb.bag - 0.5) * vec3(0.75, 0.40, 0.75));
        float det1 = texture(uSmoke, pc * 4.6 + (pf.ba - 0.5).xyx * 0.22).g;
        float det2 = texture(uSmoke, pc * 8.8 - (pf.ab - 0.5).yxy * 0.18).g;
        float n = pb.r * 0.36 + pf.g * 0.28 + det1 * 0.22 + det2 * 0.14;

        float kp = 1.0 - exp(-1.55 * e);
        puff = smoothstep(0.0, 1.55 * H, kp * 1.62 - (1.0 - n) * 2.25 + 1.02) * smoothstep(0.0, 0.06, kp);

        // Dual-frequency curling filaments (band-limited so thin sheets never step-alias)
        float k = 2.0 * (1.0 - exp(-0.8 * e));
        float sheet1 = 1.0 - smoothstep(0.0, 0.085 + 0.040 * k, abs(pf.g - 0.5));
        float sheet2 = 1.0 - smoothstep(0.0, 0.075 + 0.030 * k, abs(det1 - 0.5));
        wisp = k * (0.005 + sheet1 * 0.78 + sheet2 * 0.42) * 0.46;

        ink = smoothstep(0.18, 0.66, dyeS.a * (0.42 + 1.22 * n));
      }

      float billowShadow(vec3 sc, float e, vec3 dir) {
        float b = smoothstep(0.34, 0.68, texture(uSmoke, sc + dir * (0.55 * 0.165)).r + min(e, 2.2) * 0.42);
        return exp(-b * 3.6);
      }

      void main() {
        vec2 uv = gl_FragCoord.xy / uSize;
        vec2 ndc = uv * 2.0 - 1.0;
        float aspect = uSize.x / uSize.y;

        vec3 ro = uCamPos;
        vec3 fwd = normalize(-ro);
        vec3 right = normalize(cross(fwd, vec3(0.0, 1.0, 0.0)));
        vec3 up = cross(right, fwd);
        float fovScale = 0.74;
        vec3 rd = normalize(fwd + right * (ndc.x * aspect * fovScale) + up * (ndc.y * fovScale));

        vec3 lo = LO;
        vec3 hi = LO + GRID * H;
        vec3 inv = 1.0 / (rd + vec3(1e-7));
        vec3 t0 = (lo - ro) * inv;
        vec3 t1 = (hi - ro) * inv;
        vec3 tmin = min(t0, t1);
        vec3 tmax = max(t0, t1);
        float ta = max(max(max(tmin.x, tmin.y), tmin.z), 0.0);
        float tb = min(min(tmax.x, tmax.y), tmax.z);
        if (tb <= ta) {
          fragColor = vec4(0.0, 0.0, 0.0, 1.0);
          return;
        }

        // 96 steps + 4x4 ordered Bayer dither (16 sub-step offsets) resolved by 3x3 tent -> zero stepping, zero grain!
        const int STEPS = 96;
        float stepLen = (tb - ta) / float(STEPS);
        // Unstructured per-pixel jitter: an ordered pattern survives the blur as a visible lattice
        float bayer = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233)) + uSeed) * 43758.5453);

        // 2 extra embedded 3D ionizing stars inside the nebula that physically illuminate surrounding gas!
        vec3 starC = vec3(sin(uSeed * 2.3) * 1.25, cos(uSeed * 1.7) * 0.75, 0.35 * sin(uSeed * 3.1));
        vec3 starD = vec3(cos(uSeed * 1.9 + 2.1) * 1.15, -sin(uSeed * 2.1) * 0.80, 0.30 * cos(uSeed * 2.7));
        vec3 starColC = mix(uLightColB, vec3(0.45, 1.65, 2.85), 0.55);
        vec3 starColD = mix(uLightColA, vec3(2.65, 1.45, 0.65), 0.45);

        vec3 accum = vec3(0.0);
        float trans = 1.0;

        for (int i = 0; i < STEPS; i++) {
          float t = ta + (float(i) + bayer) * stepLen;
          vec3 p = ro + rd * t;

          float puff, wisp, e, ink;
          vec3 sc, dye;
          sampleCloud(p, puff, wisp, e, sc, dye, ink);
          float dens = puff * 1.05 + wisp * 1.15;
          if (dens > 0.004) {
            vec3 toA = uLightA - p;
            float distA = length(toA);
            vec3 dirA = toA / max(distA, 0.001);
            float shA = billowShadow(sc, e, dirA);
            // Localized incandescent Trapezium core (small radius so shadows stay deep)
            float coreHot = exp(-distA * 3.6) * 1.65;
            float fallA = (exp(-distA * 1.45) + coreHot) * (0.06 + 0.94 * shA);

            vec3 toB = uLightB - p;
            float distB = length(toB);
            vec3 dirB = toB / max(distB, 0.001);
            float shB = billowShadow(sc, e, dirB);
            float fallB = (exp(-distB * 1.55) + exp(-distB * 3.8) * 1.15) * (0.06 + 0.94 * shB);

            // Embedded stars C & D: tight, small area of effect lighting up only nearby gas pockets
            float distC = length(starC - p);
            float distD = length(starD - p);
            vec3 starGasGlow = starColC * exp(-distC * 4.2) * 0.95
                             + starColD * exp(-distD * 4.2) * 0.90;

            float shK = billowShadow(sc, e, uKeyDir);
            float rimPhase = 0.55 + 0.45 * max(dot(rd, -uKeyDir), 0.0);

            // Deep saturated dye without clipping to pastel white
            vec3 dyeCol = max(dye, vec3(0.02));
            float dyeLum = dot(dyeCol, vec3(0.299, 0.587, 0.114));
            dyeCol = max(mix(vec3(dyeLum), dyeCol, 1.35), vec3(0.02));

            vec3 internalGlow = uLightColA * fallA * 1.05 + uLightColB * fallB * 0.95 + starGasGlow;
            vec3 rimLight = uKeyCol * (0.02 + 0.98 * shK) * rimPhase * (0.42 + 0.55 * wisp);

            float coreDarken = mix(1.0, 0.34, smoothstep(0.18, 0.92, puff));
            vec3 scatter = dyeCol * (internalGlow * 0.72 + rimLight * 0.78 + vec3(0.01)) * coreDarken
                         + internalGlow * (0.16 + 0.34 * (1.0 - puff * 0.65));

            float inkEdge = smoothstep(0.08, 0.36, ink) * (1.0 - smoothstep(0.36, 0.76, ink));
            scatter = scatter * mix(1.0, 0.02, ink) + (uLightColA * 0.14 + uKeyCol * 0.14) * inkEdge * (0.3 + 0.7 * shK);

            float sigma = dens * (3.9 + ink * 3.8);
            float alpha = 1.0 - exp(-sigma * stepLen * 0.85);
            accum += trans * scatter * alpha * 0.92;
            trans *= (1.0 - alpha);
            if (trans < 0.01) break;
          }
        }

        vec2 edge = abs(ndc);
        float vig = smoothstep(1.0, 0.78, edge.x) * smoothstep(1.0, 0.78, edge.y);
        accum *= vig;
        trans = mix(1.0, trans, vig);

        fragColor = vec4(accum, trans);
      }
    `,
  });

  const smoothMat = new RawShaderMaterial({
    glslVersion: GLSL3,
    vertexShader,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tRaw: { value: rawRT.texture },
      uTexel: { value: [1 / SNAP_W, 1 / SNAP_H] },
    },
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform sampler2D tRaw;
      uniform vec2 uTexel;
      out vec4 fragColor;
      void main() {
        vec2 uv = gl_FragCoord.xy * uTexel;
        // 3x3 Gaussian-weighted tent resolve to cleanly blend the 4x4 Bayer sub-steps
        vec4 sum = vec4(0.0);
        float wSum = 0.0;
        const float K[5] = float[5](1.0, 4.0, 6.0, 4.0, 1.0);
        for (int j = -2; j <= 2; j++) {
          for (int i = -2; i <= 2; i++) {
            float w = K[i + 2] * K[j + 2];
            sum += texture(tRaw, uv + vec2(float(i), float(j)) * uTexel) * w;
            wSum += w;
          }
        }
        fragColor = sum / wSum;
      }
    `,
  });

  const snapScene = quad(snapshotMat);
  const smoothScene = quad(smoothMat);
  const snapCam = new OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const snapshots = [];
  let genCount = Math.max(0, Math.floor(initialId));
  let replaceCursor = 0;
  let activeJob = null;

  function beginJob(id, rec) {
    sim.clear(renderer);
    renderer.setClearColor(0x000000, 0);
    for (const dtRT of dyes) {
      renderer.setRenderTarget(dtRT);
      renderer.clear(true, false, false);
    }
    sim.dt.value = 1 / 32;
    sim.passes.confine.uniforms.vorticity.value = rec.vorticity;
    sim.passes.forces.uniforms.uSeed.value = rec.seed;
    sim.passes.forces.uniforms.uStirMode.value = rec.stirMode;
    sim.passes.forces.uniforms.uStirGain.value = rec.stirGain;
    dyeMat.uniforms.uSeed.value = rec.seed;
    dyeMat.uniforms.uStirMode.value = rec.stirMode;
    dyeMat.uniforms.uInkStrength.value = rec.inkStrength;
    dyeMat.uniforms.uColA.value.copy(rec.colA);
    dyeMat.uniforms.uColB.value.copy(rec.colB);
    dyeMat.uniforms.uColC.value.copy(rec.colC);
    activeJob = { id, rec, step: 0 };
  }

  function advanceOneStep() {
    const { rec, step } = activeJob;
    const ph = step / rec.steps;
    sim.passes.forces.uniforms.uPhase.value = ph;
    dyeMat.uniforms.uPhase.value = ph;
    sim.step(renderer);

    dyeMat.uniforms.tState.value = sim.texture;
    dyeMat.uniforms.tDye.value = dyes[0].texture;
    sim.run(renderer, dyeMat, dyes[1]);
    dyes.reverse();
    activeJob.step++;
  }

  function finishJob(inUseTexture = null) {
    const { id, rec } = activeJob;
    let snapRT;
    let slotIdx = -1;

    if (snapshots.length < MAX_POOL) {
      snapRT = target(LinearFilter, SNAP_W, SNAP_H, RGBAFormat);
      snapRT.texture.wrapS = ClampToEdgeWrapping;
      snapRT.texture.wrapT = ClampToEdgeWrapping;
    } else {
      // Reuse the oldest pooled render target that isn't currently displayed on screen
      for (let tries = 0; tries < MAX_POOL; tries++) {
        const idx = (replaceCursor + tries) % MAX_POOL;
        if (snapshots[idx].texture !== inUseTexture) {
          slotIdx = idx;
          replaceCursor = (idx + 1) % MAX_POOL;
          break;
        }
      }
      snapRT = snapshots[slotIdx].target;
    }

    snapshotMat.uniforms.tCarry.value = sim.carried;
    snapshotMat.uniforms.tDye.value = dyes[0].texture;
    snapshotMat.uniforms.uCamPos.value.copy(rec.camPos);
    snapshotMat.uniforms.uLightA.value.copy(rec.lightA);
    snapshotMat.uniforms.uLightB.value.copy(rec.lightB);
    snapshotMat.uniforms.uLightColA.value.copy(rec.lightColA);
    snapshotMat.uniforms.uLightColB.value.copy(rec.lightColB);
    snapshotMat.uniforms.uKeyDir.value.copy(rec.keyDir);
    snapshotMat.uniforms.uKeyCol.value.copy(rec.keyCol);
    snapshotMat.uniforms.uSeed.value = rec.seed;

    renderer.autoClear = true;
    renderer.setRenderTarget(rawRT);
    renderer.render(snapScene, snapCam);
    renderer.setRenderTarget(snapRT);
    renderer.render(smoothScene, snapCam);

    const entry = {
      id,
      name: rec.name,
      stirMode: rec.stirMode,
      seed: rec.seed,
      texture: snapRT.texture,
      target: snapRT,
      skyOffset: rec.skyOffset,
    };
    if (slotIdx >= 0) {
      snapshots[slotIdx] = entry;
    } else {
      snapshots.push(entry);
    }
    activeJob = null;
  }

  // Generate 1 initial nebula synchronously so startup is super fast, then queue the rest in the background
  const prevTarget = renderer.getRenderTarget();
  const prevAutoClear = renderer.autoClear;
  const firstId = genCount++;
  beginJob(firstId, makeRecipe(firstId));
  renderer.autoClear = false;
  while (activeJob.step < activeJob.rec.steps) {
    advanceOneStep();
  }
  finishJob();
  renderer.autoClear = prevAutoClear;
  renderer.setRenderTarget(prevTarget);

  // Called once per animation frame: advances 1 fluid step until the pool of 16 nebulas is full, then stops!
  let bgFrame = 0;
  function stepBackground(r, inUseTexture = null) {
    if (snapshots.length >= MAX_POOL) return;
    bgFrame++;
    // Once we have 4 ready nebulas, throttle background generation to every 3rd frame to keep GPU budget free
    if (snapshots.length >= 4 && (bgFrame % 3) !== 0) return;
    const prevT = r.getRenderTarget();
    const prevAC = r.autoClear;
    if (!activeJob) {
      const nextId = genCount++;
      beginJob(nextId, makeRecipe(nextId));
    }
    r.autoClear = false;
    if (activeJob.step < activeJob.rec.steps) {
      advanceOneStep();
    } else {
      finishJob(inUseTexture);
    }
    r.autoClear = prevAC;
    r.setRenderTarget(prevT);
  }

  return {
    snapshots,
    texture: snapshots[0].texture,
    stepBackground,
  };
}
