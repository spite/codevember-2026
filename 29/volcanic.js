import {
  Scene,
  Mesh,
  InstancedMesh,
  ShaderMaterial,
  SphereGeometry,
  PlaneGeometry,
  BoxGeometry,
  CylinderGeometry,
  Object3D,
  Vector2,
  Vector3,
  Matrix4,
  Color,
  BackSide,
  InstancedBufferAttribute,
  BufferGeometry,
  Float32BufferAttribute,
  DataTexture,
  RGBAFormat,
  RepeatWrapping,
  LinearMipmapLinearFilter,
  LinearFilter,
  CustomBlending,
  OneFactor,
  OneMinusSrcAlphaFactor,
} from "three";
import { depthLayerUniforms, sceneDistanceGLSL } from "./depthLayer.js";

// WORLD 9: VOLCANIC RIFT
// Styles: 0 Iceland fissure (aa field, lava river, steam), 1 Hawaii pahoehoe (glossy ropy flows, breakouts, daylight),
// 2 ash wasteland (tephra dunes under a plume). Columnar basalt cliffs are a per-variation component.
// ---------------------------------------------------------------------------
export function createVolcanicRiftWorld(NOISE_GLSL, createStreakField) {
  const scene = new Scene();
  const lowQ = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
  const DEFINES = lowQ ? { LOW_Q: 1 } : {};
  const LOOP = 660.0;

  // Tileable relief maps, one per ground type: rg = normal xz, b = height, a = cavity
  const MAP = lowQ ? 256 : 512;
  const hash = (x, y, s) => {
    const n = Math.sin(x * 127.1 + y * 311.7 + s * 74.7) * 43758.5453;
    return n - Math.floor(n);
  };
  const wrap = (i, p) => ((i % p) + p) % p;
  const vnoise = (u, v, p, s) => {
    const fx = u * p, fy = v * p;
    const ix = Math.floor(fx), iy = Math.floor(fy);
    let tx = fx - ix, ty = fy - iy;
    tx = tx * tx * (3 - 2 * tx);
    ty = ty * ty * (3 - 2 * ty);
    const a = hash(wrap(ix, p), wrap(iy, p), s), b = hash(wrap(ix + 1, p), wrap(iy, p), s);
    const c = hash(wrap(ix, p), wrap(iy + 1, p), s), d = hash(wrap(ix + 1, p), wrap(iy + 1, p), s);
    return a + (b - a) * tx + (c - a + (a - b + d - c) * tx) * ty;
  };
  // F1, F2, nearest seed offset and its hash, for a periodic Voronoi with p cells per tile
  const vor = { f1: 0, f2: 0, dx: 0, dy: 0, id: 0 };
  const voronoi = (u, v, p, s) => {
    const fx = u * p, fy = v * p;
    const ix = Math.floor(fx), iy = Math.floor(fy);
    let f1 = 9, f2 = 9;
    for (let j = -1; j <= 1; j++) {
      for (let i = -1; i <= 1; i++) {
        const cx = wrap(ix + i, p), cy = wrap(iy + j, p);
        const px = ix + i + 0.1 + 0.8 * hash(cx, cy, s);
        const py = iy + j + 0.1 + 0.8 * hash(cx, cy, s + 7.3);
        const d = Math.hypot(px - fx, py - fy);
        if (d < f1) { f2 = f1; f1 = d; vor.dx = fx - px; vor.dy = fy - py; vor.id = hash(cx, cy, s + 3.1); } else if (d < f2) f2 = d;
      }
    }
    vor.f1 = f1;
    vor.f2 = f2;
    return vor;
  };
  function bakeMap(heightFn, str, size = MAP) {
    const h = new Float32Array(size * size);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) h[y * size + x] = heightFn(x / size, y / size);
    const tmp = new Float32Array(size * size), blur = new Float32Array(size * size);
    const R = Math.max(2, Math.round(size / 100));
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      let s = 0;
      for (let k = -R; k <= R; k++) s += h[y * size + wrap(x + k, size)];
      tmp[y * size + x] = s / (2 * R + 1);
    }
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      let s = 0;
      for (let k = -R; k <= R; k++) s += tmp[wrap(y + k, size) * size + x];
      blur[y * size + x] = s / (2 * R + 1);
    }
    const data = new Uint8Array(size * size * 4);
    const k = str * (size / 512);
    for (let y = 0; y < size; y++) {
      const ym = wrap(y - 1, size), yp = wrap(y + 1, size);
      for (let x = 0; x < size; x++) {
        const xm = wrap(x - 1, size), xp = wrap(x + 1, size);
        const dx = (h[y * size + xm] - h[y * size + xp]) * k;
        const dy = (h[ym * size + x] - h[yp * size + x]) * k;
        const inv = 1 / Math.hypot(dx, dy, 1);
        const i4 = (y * size + x) * 4;
        data[i4] = Math.round((dx * inv * 0.5 + 0.5) * 255);
        data[i4 + 1] = Math.round((dy * inv * 0.5 + 0.5) * 255);
        data[i4 + 2] = Math.round(Math.max(0, Math.min(1, h[y * size + x])) * 255);
        data[i4 + 3] = Math.round(Math.max(0, Math.min(1, 0.5 + (h[y * size + x] - blur[y * size + x]) * 3.0)) * 255);
      }
    }
    const tex = new DataTexture(data, size, size, RGBAFormat);
    tex.wrapS = tex.wrapT = RepeatWrapping;
    tex.generateMipmaps = true;
    tex.minFilter = LinearMipmapLinearFilter;
    tex.magFilter = LinearFilter;
    tex.anisotropy = 8;
    tex.needsUpdate = true;
    return tex;
  }
  const sq = (x) => Math.sqrt(Math.max(0, Math.min(1, x)));
  // Aa clinker: angular blocks of several sizes
  const ridged = (u, v, p, s) => 1 - Math.abs(vnoise(u, v, p, s) * 2 - 1);
  const aaMap = bakeMap((u, v) => {
    const wu = u + (vnoise(u, v, 8, 31) - 0.5) * 0.03, wv = v + (vnoise(u, v, 8, 32) - 0.5) * 0.03;
    voronoi(wu, wv, 9, 4);
    const b1 = (0.3 + 0.7 * vor.id) * Math.sqrt(Math.min(1, (vor.f2 - vor.f1) * 3.5));
    voronoi(wu, wv, 22, 5);
    const b2 = (0.25 + 0.75 * vor.id) * Math.sqrt(Math.min(1, (vor.f2 - vor.f1) * 3.5));
    const lump = ridged(wu, wv, 4, 1);
    return Math.max(b1 * 0.6, b2 * 0.45 + ridged(wu, wv, 40, 3) * 0.08) + lump * lump * 0.3 + vnoise(u, v, 128, 6) * 0.03;
  }, 9.0);
  // Pahoehoe: billowy inflated lobes with curving seams, ropes in patches, fine vesicles
  const fbmT = (u, v, p, s, oct) => {
    let a = 0.5, t = 0;
    for (let i = 0; i < oct; i++) { t += a * vnoise(u, v, p << i, s + i * 3.7); a *= 0.5; }
    return t / (1 - Math.pow(0.5, oct));
  };
  const pahMap = bakeMap((u, v) => {
    const wu = u + (vnoise(u, v, 3, 11) - 0.5) * 0.15, wv = v + (vnoise(u, v, 3, 12) - 0.5) * 0.15;
    // Lobe edges wander and chip at finer scales instead of tracing one smooth curve
    const base = fbmT(wu, wv, 4, 13, 4) + (vnoise(u, v, 24, 15) - 0.5) * 0.07 + (vnoise(u, v, 64, 16) - 0.5) * 0.035;
    const lobes = Math.pow(Math.min(1, Math.max(0, (base - 0.28) / 0.44)), 0.6) * 0.75 + base * 0.25;
    const toes = vnoise(wu, wv, 12, 14) ** 2;
    return lobes * 0.6 + toes * 0.22 + vnoise(u, v, 64, 18) * 0.05 + vnoise(u, v, 128, 17) * 0.04 + 0.08;
  }, 5.0);
  // Tephra: wind ripples with sinuous crests, grain, scattered lapilli
  const ashMap = bakeMap((u, v) => {
    const ph = u * 22 + v * 3 + (vnoise(u, v, 4, 21) - 0.5) * 3.0 + (vnoise(u, v, 13, 22) - 0.5) * 0.8;
    const f = ph - Math.floor(ph);
    const rip = f < 0.72 ? f / 0.72 : (1 - f) / 0.28;
    voronoi(u, v, 48, 23);
    const peb = vor.id > 0.82 ? sq(1 - (vor.f1 / 0.32) ** 2) : 0;
    return rip * rip * (3 - 2 * rip) * 0.3 * (0.6 + 0.6 * vnoise(u, v, 6, 24)) + vnoise(u, v, 200, 25) * 0.08 + peb * 0.25 + 0.2;
  }, 4.0);

  // Uniforms shared by every material of the world (same objects, so one write updates all)
  const U = {
    uTime: { value: 0 },
    uTravelZ: { value: 0 },
    uPortalPos: { value: new Vector3(0, 0, -290) },
    uPortalOpen: { value: 0 },
    uAccent: { value: new Color(1.45, 0.72, 0.16) },
    uStyleW: { value: new Vector3(1, 0, 0) },
    uColumns: { value: 1 },
    uSeedOff: { value: new Vector2(0, 0) },
    uRiverW: { value: 9 },
    uHillAmp: { value: 1 },
    uSkyTex: { value: null },
    uSkyVP: { value: new Matrix4() },
    uSkyOn: { value: 0 },
    uCliffD: { value: 50 },
    uCliffH: { value: 26 },
    uSunDir: { value: new Vector3(0.3, 0.2, -0.9).normalize() },
    uSunCol: { value: new Color(2, 1.8, 1.6) },
    uSkyAmb: { value: new Color(0.2, 0.22, 0.26) },
    uGroundAmb: { value: new Color(0.03, 0.03, 0.03) },
    uZenith: { value: new Color(0.05, 0.08, 0.15) },
    uHorizon: { value: new Color(0.2, 0.2, 0.22) },
    uSunHaze: { value: 0.5 },
    uGlowSky: { value: new Color(0, 0, 0) },
    uLavaRad: { value: new Color(1, 0.3, 0.05) },
    uLavaAmt: { value: 1 },
    uLavaSpeed: { value: 1.5 },
    uCrust: { value: 0.5 },
    uBreak: { value: 0.7 },
    uMoss: { value: 0.5 },
    uFogDens: { value: 0.0015 },
    uWind: { value: new Vector2(0.6, 0.2) },
    uPlate: { value: 1 },
    uSnow: { value: 0 },
    uMtnCol: { value: new Color(0.03, 0.03, 0.035) },
    uShadowAmt: { value: 0 },
    uShadowCov: { value: 0.5 },
    uShadowBase: { value: 700 },
    uOne: { value: 1 },
  };

  const COMMON_GLSL = /* glsl */ `
    uniform sampler2D uSkyTex;
    uniform mat4 uSkyVP;
    uniform float uSkyOn;
    // The sky as drawn behind this direction (the half-res sky target), so far land dissolves into exactly what's there
    vec3 skyBehind(vec3 dir, vec3 fallback) {
      if (uSkyOn < 0.5) return fallback;
      vec4 c = uSkyVP * vec4(dir, 0.0);
      vec2 uv = c.w > 1e-4 ? clamp(c.xy / c.w * 0.5 + 0.5, 0.0, 1.0) : vec2(0.5);
      return texture2D(uSkyTex, uv).rgb;
    }
    // Done before the wrap of walls, plumes and snags (605-630) and the terrain mesh's far edge (626)
    float farDissolve(vec3 P) { return smoothstep(470.0, 600.0, -P.z); }
    uniform float uTime;
    uniform float uTravelZ;
    uniform vec3 uStyleW;
    uniform float uColumns;
    uniform vec2 uSeedOff;
    uniform float uRiverW;
    uniform float uHillAmp;
    uniform float uCliffD;
    uniform float uCliffH;
    uniform vec3 uSunDir;
    uniform vec3 uSunCol;
    uniform vec3 uSkyAmb;
    uniform vec3 uGroundAmb;
    uniform vec3 uZenith;
    uniform vec3 uHorizon;
    uniform float uSunHaze;
    uniform vec3 uGlowSky;
    uniform vec3 uLavaRad;
    uniform float uLavaAmt;
    uniform float uFogDens;
    uniform vec2 uWind;
    uniform vec3 uMtnCol;
    // Always 1: loop bounds read it so ANGLE/FXC keeps loops rolled instead of inlining every iteration
    uniform int uOne;

    float riverC(float wz) { return sin(wz * 0.015) * 10.5 + cos(wz * 0.031 + 0.8) * 3.8; }
    float riverHW(float wz) { return uRiverW * (1.0 + 0.3 * sin(wz * 0.021 + 2.0) + 0.18 * sin(wz * 0.057 + 0.4)); }
    float cliffDist(float wz, float side) { return uCliffD + 9.0 * sin(wz * 0.0093 + side * 1.7 + uSeedOff.x) + 4.0 * sin(wz * 0.037 + side * 4.1); }
    // 0..1 height of the column cliff along each wall: sections of cliff with gaps between them
    float cliffProfO(float wz, float side, float o) {
      float s = side * 2.3 + uSeedOff.y * 0.01;
      float p = 0.5 + 0.32 * sin(wz * 0.0061 + s) + 0.22 * sin(wz * 0.0173 + s * 2.1 + 1.0) + 0.1 * sin(wz * 0.047 + s * 3.7) + o;
      return smoothstep(0.5, 0.62, p) * uColumns;
    }
    float cliffProf(float wz, float side) { return cliffProfO(wz, side, 0.0); }
    // Sky radiance without clouds: also the colour of the haze everything fades into
    vec3 atmos(vec3 d) {
      float up = clamp(d.y, 0.0, 1.0);
      vec3 col = mix(uHorizon, uZenith, pow(up, 0.5));
      col *= mix(1.0, 0.82, clamp(-d.y * 6.0, 0.0, 1.0));
      float mu = max(dot(d, uSunDir), 0.0);
      col += uSunCol * uSunHaze * (0.05 * pow(mu, 6.0) + 0.25 * pow(mu, 48.0)) * exp(-up * 3.0);
      float along = abs(d.z) / max(length(d.xz), 1e-3);
      col += uGlowSky * exp(-abs(d.y) * 16.0) * pow(along, 8.0);
      return col;
    }


    // Light from the lava river: a long emissive strip on the valley floor
    vec3 lavaLight(vec3 P, vec3 N) {
      float wz = P.z - uTravelZ;
      float rc = riverC(wz);
      float hw = riverHW(wz);
      float dx = P.x - rc;
      float near = rc + sign(dx) * min(abs(dx), hw * 0.8);
      vec3 toL = vec3(near - P.x, -12.9 - P.y, 0.0);
      float d = length(toL) + 0.6;
      float cosT = clamp(dot(N, toL / d) * 0.75 + 0.25, 0.0, 1.0);
      return uLavaRad * cosT * (hw * 1.6) / (hw * 1.6 + d * 2.2);
    }
  `;

  const HEIGHT_GLSL = /* glsl */ `
    // Valley floor, flow lobes or ash dunes, the lava channel and (optionally) column-cliff plateaus with talus
    // 1 where the mesh is dense enough for creased gullies, lower where its vertices spread out
    float gDetail = 1.0;
    float terrainH(vec2 w, out float lava, out vec3 zone) {
      float rc = riverC(w.y);
      float ax = w.x - rc;
      float adx = abs(ax);
      float hw = riverHW(w.y);
      vec2 q = w + uSeedOff;
      float macro = fbm2(q * 0.0042);
      float med = fbm2(q * vec2(0.026, 0.018) + vec2(macro * 2.3, 0.0));
      float valley = smoothstep(45.0, 330.0, adx);
      float h = -12.6 + valley * valley * (40.0 + 150.0 * macro) * uHillAmp + (macro - 0.5) * 3.0;
      // Drainage gullies cut down the valley sides
      vec2 gq = vec2(q.x * 0.006 + macro * 1.5, q.y * (0.03 + 0.024 * macro) + med * 2.6 + macro * 5.0);
      // Rounded crease: sharp only where the mesh can resolve it, so far slopes don't facet
      float ck = mix(0.3, 0.04, gDetail);
      float g0 = vnoise2(gq) * 2.0 - 1.0, g1 = vnoise2(gq * vec2(2.1, 2.7) + 5.0) * 2.0 - 1.0;
      float gul = 1.0 + ck - sqrt(g0 * g0 + ck * ck);
      float gul2 = (1.0 + ck - sqrt(g1 * g1 + ck * ck)) * mix(0.4, 1.0, gDetail);
      h -= (gul * gul * 14.0 * (0.35 + 1.1 * med) + gul2 * gul2 * 5.0) * smoothstep(0.02, 0.3, valley) * uHillAmp;
      // Lava flow units: stacked sheets with steep 1-3 m fronts
      float lobes = smoothstep(0.46, 0.53, med) * 1.8 + smoothstep(0.57, 0.63, med) * 1.4 + med * 1.2;
      // Aa rubble piles
      float pile = 1.0 - abs(vnoise2(q * 0.11) * 2.0 - 1.0);
      lobes += uStyleW.x * pile * pile * 1.3;
      // Hawaii: inflated sheets and tumuli
      lobes += uStyleW.y * pow(vnoise2(q * 0.07 + 3.0), 3.0) * 3.5;
      // Ash: transverse dunes, long windward slope and a steep slip face below a sharp crest
      float duneF = fract(dot(q, vec2(0.83, 0.56)) / 46.0 + med * 1.6 + macro * 0.8);
      float duneS = duneF < 0.78 ? duneF / 0.78 : (1.0 - duneF) / 0.22;
      float dune = duneS * duneS * (3.0 - 2.0 * duneS) * (2.0 + 4.5 * med) + med * 3.0;
      h += ((uStyleW.x + uStyleW.y) * lobes + uStyleW.z * dune) * (1.0 - valley * 0.6);
      float chan = 1.0 - smoothstep(hw - 2.5 - uStyleW.z * 6.0, hw + 3.0 + uStyleW.z * 12.0, adx);
      h += exp(-pow((adx - hw - 3.0) / 3.6, 2.0)) * 1.6 * uStyleW.x;
      h = mix(h, -13.0 - 0.6 * uStyleW.z, chan * (uStyleW.x + uStyleW.z * 0.35));
      float talus = 0.0;
      if (uColumns > 0.5) {
        float side = ax < 0.0 ? -1.0 : 1.0;
        float D = cliffDist(w.y, side);
        // Behind the wall line the end faces of a section wander in bays and spurs instead of running straight back
        float bay = (vnoise2(vec2(adx * 0.045, w.y * 0.03 + side * 7.0)) - 0.5) * 0.35 * smoothstep(D + 6.0, D + 26.0, adx);
        float ch = uCliffH * cliffProfO(w.y, side, bay);
        float prof = ch / uCliffH;
        float plat = smoothstep(D + 4.0, D + mix(32.0, 8.0, prof), adx + (med - 0.5) * 14.0 * (1.0 - prof));
        // Ragged skyline: column groups broken off at different heights along the wall
        float rag = vnoise2(vec2(w.y * 0.13, adx * 0.13 + side * 5.0)) * 0.7 + vnoise2(vec2(w.y * 0.41, adx * 0.41 + side * 9.0)) * 0.3;
        float top = -13.0 + ch * (0.9 + 0.2 * rag) + (macro - 0.5) * 3.0 * ch / uCliffH + valley * 30.0 * uHillAmp;
        float tw = 3.0 + ch * (0.55 + 0.35 * uStyleW.z);
        talus = pow(clamp((adx - (D - tw)) / tw, 0.0, 1.0), 1.6) * ch * (0.32 + 0.22 * uStyleW.z);
        h = max(h, -13.0 + talus + (med - 0.5) * 1.5 * step(0.01, talus));
        h = mix(h, max(h, top), plat);
        talus = smoothstep(0.3, 1.5, talus) * (1.0 - plat);
      }
      zone = vec3(macro, med, talus);
      lava = chan;
      return h;
    }
  `;

  // 1. Sky: haze gradient, distant ranges and a raymarched cloud deck (rendered at half resolution by the world loader)
  const skyMat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    defines: DEFINES,
    uniforms: {
      ...U,
      uCloudCover: { value: 0.8 },
      uCloudBase: { value: 380 },
      uCloudTop: { value: 1100 },
      uCloudDark: { value: new Color(0.1, 0.1, 0.12) },
      uCloudLit: { value: new Color(0.5, 0.5, 0.55) },
      uCloudGlow: { value: new Color(0, 0, 0) },
      uSunDisc: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        vec4 clip = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position = clip.xyww;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform float uCloudCover;
      uniform float uCloudBase;
      uniform float uCloudTop;
      uniform vec3 uCloudDark;
      uniform vec3 uCloudLit;
      uniform vec3 uCloudGlow;
      uniform float uSunDisc;
      varying vec3 vDir;
      ${NOISE_GLSL}
      ${COMMON_GLSL}

      float n1(float x, float s) { return vnoise2(vec2(x, s)); }

      // Ridge line of a distant range (elevation in radians) for an azimuth
      float ridge(float az, float layer) {
        float s = layer * 17.0 + uSeedOff.x * 0.01;
        float r = n1(az * 3.0, s) * 0.6 + n1(az * 9.0, s + 3.0) * 0.28 + n1(az * 27.0, s + 5.0) * 0.12;
        // Iceland: flat-topped table mountains
        float tuya = smoothstep(0.42, 0.5, n1(az * 2.2, s + 9.0)) * 0.03 + r * 0.012;
        // Hawaii: broad shield
        float shield = 0.034 * exp(-pow((az - 0.25 - layer * 0.6) * 1.4, 2.0)) + r * 0.004;
        // Ash: the volcano's broad truncated cone
        float dz = abs(az - uSeedOff.x * 0.0001) / (0.42 + layer * 0.3);
        float cone = max(0.0, 1.0 - dz) * 0.075 * (1.0 - layer * 0.4);
        cone = min(cone, 0.06 * (1.0 - layer * 0.4)) + r * 0.008 + 0.004;
        return (tuya * uStyleW.x + shield * uStyleW.y + cone * uStyleW.z) * (1.0 - layer * 0.45) - 0.006;
      }

      float cloudDensity(vec3 p, float hf) {
        vec2 q = vec2(p.x, p.z - uTravelZ) + uWind * uTime * 6.0 + uSeedOff * 3.0;
        float cov = fbm2(q * 0.00055);
        // Cumulus taper from a broad base to a domed top instead of rising as straight-walled prisms
        float tap = hf * hf * 0.35 * uStyleW.y;
        float shape = smoothstep(1.0 - uCloudCover - 0.12 + tap, 1.0 - uCloudCover + 0.22 + tap, cov);
        if (shape < 0.01) return 0.0;
        float er = fbm3(vec3(q * 0.0042, hf * 2.5 + uTime * 0.01));
        // Cumulus: a finer octave cauliflowers the edges
        if (uStyleW.y > 0.5) er += (vnoise3(vec3(q * 0.019, hf * 9.0 - uTime * 0.03)) - 0.5) * 0.3;
        // Ash canopy: a pouched, lumpy underside
        float hb = hf - uStyleW.z * (er - 0.45) * 0.35;
        float prof = smoothstep(0.0, mix(0.12, 0.08, uStyleW.y), hb) * smoothstep(1.0, mix(0.35, 0.75, shape), hf);
        float d = shape * prof;
        if (d < 0.01) return 0.0;
        return clamp((d - (1.0 - er) * 0.55 * (1.0 - d * 0.5)) * mix(2.2, 2.7, uStyleW.y), 0.0, 1.0);
      }

      void main() {
        vec3 d = normalize(vDir);
        vec3 col = atmos(d);
        float az = atan(d.x, -d.z);

        // Sun disc (seen through haze or ash)
        float mu = dot(d, uSunDir);
        col += uSunCol * uSunDisc * smoothstep(0.99985, 0.99993, mu) * 6.0;

        // Distant ranges in two layers of aerial perspective
        if (d.y < 0.12) {
          for (int L = 1; L >= 0; L--) {
            float layer = float(L);
            float rh = ridge(az, layer);
            if (d.y < rh) {
              float dist = mix(3500.0, 9000.0, layer);
              float slope = (ridge(az + 0.004, layer) - rh) / 0.004;
              float shade = clamp(-slope * sign(uSunDir.x) * 8.0 + 0.4, 0.0, 1.0);
              vec3 lit = uMtnCol * (0.6 + 0.6 * shade);
              // Snow on the Icelandic table tops
              lit = mix(lit, uSkyAmb * 0.9 + uSunCol * 0.25 * max(uSunDir.y, 0.0), uStyleW.x * smoothstep(rh - 0.004, rh - 0.001, d.y) * step(0.02, rh) * 0.7);
              col = mix(lit, atmos(vec3(d.x, 0.0, d.z)), 1.0 - exp(-dist * uFogDens * 0.15));
            }
          }
        }

        // Cloud deck: curved slab, lit by the sun from above and by the lava from below
        if (d.y > -0.02 && uCloudCover > 0.01) {
          const float PR = 20000.0;
          float h0 = uCloudBase, h1 = uCloudTop;
          float bb = PR * max(d.y, 0.0);
          float t0 = -bb + sqrt(bb * bb + 2.0 * PR * h0 + h0 * h0);
          float t1 = min(-bb + sqrt(bb * bb + 2.0 * PR * h1 + h1 * h1), 9000.0);
          if (t1 > t0) {
            #ifdef LOW_Q
              const int STEPS = 10;
            #else
              const int STEPS = 16;
            #endif
            float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
            float dt = (t1 - t0) / float(STEPS);
            vec3 acc = vec3(0.0);
            float tr = 1.0;
            float tFirst = t1;
            for (int i = 0; i < STEPS * uOne; i++) {
              if (tr < 0.03) break;
              float t = t0 + (float(i) + ign) * dt;
              vec3 p = d * t;
              float alt = length(p + vec3(0.0, PR, 0.0)) - PR;
              float hf = clamp((alt - h0) / (h1 - h0), 0.0, 1.0);
              // Density here and a step toward the sun (one call site for both)
              float den = 0.0, denL = 0.0;
              for (int k = 0; k < 2; k++) {
                #ifdef LOW_Q
                  if (k == 1) break;
                #endif
                vec3 pk = k == 0 ? p : p + uSunDir * 140.0;
                float hk = k == 0 ? hf : clamp(hf + uSunDir.y * 140.0 / (h1 - h0), 0.0, 1.0);
                float dk = cloudDensity(pk, hk);
                if (k == 0) { den = dk; if (den <= 0.002) break; } else denL = dk;
              }
              #ifdef LOW_Q
                denL = den * (1.0 - hf);
              #endif
              if (den > 0.002) {
                tFirst = min(tFirst, t);
                float a = 1.0 - exp(-den * 0.018 * dt);
                float sunT = exp(-denL * 3.5) * (1.0 - exp(-den * 6.0));
                float ph = 0.6 + 1.6 * pow(max(dot(d, uSunDir), 0.0), 8.0);
                vec3 c = mix(uCloudDark, uCloudLit, pow(hf, 0.7)) * (0.75 + 0.25 * exp(-denL * 2.0)) + uSunCol * sunT * smoothstep(-0.1, 0.1, uSunDir.y) * 0.5 * ph;
                c += uCloudGlow * exp(-hf * 4.0) * exp(-abs(p.x) * 0.003);
                c += uHorizon * uStyleW.z * 0.15 * exp(-hf * 5.0);
                acc += tr * a * c;
                tr *= 1.0 - a;
              }
            }
            // The haze is a shallow ground layer: steep rays leave it early
            float f = 1.0 - exp(-min(tFirst, 140.0 / max(d.y, 0.02)) * uFogDens);
            acc = mix(acc, atmos(d) * (1.0 - tr), f);
            col = mix(col, acc + col * tr, smoothstep(-0.02, 0.02, d.y));
          }
        }

        // Ash: an eruption column rising straight from the far cone, spreading downwind into an umbrella under the canopy
        if (uStyleW.z > 0.5 && d.y > -0.01 && d.y < 0.6) {
          float el = asin(d.y);
          float hgt = clamp(el / 0.38, 0.0, 1.0);
          float umb = smoothstep(0.5, 0.85, hgt);
          float cx = az - uSeedOff.x * 0.0001 - uWind.x * 0.08 * hgt - sign(uWind.x) * 0.45 * umb;
          float wdt = 0.15 + 0.08 * hgt + 0.55 * umb;
          vec2 bq = vec2(cx * 5.0, el * 7.0 - uTime * 0.03) + 3.0;
          float bill = fbm2(bq);
          // Cauliflower lobes: billow noise sharpens the edges of the column
          float lobe = 1.0 - abs(vnoise2(bq * 3.1 + 1.7) * 2.0 - 1.0);
          float m = smoothstep(1.0, 0.75, abs(cx) / wdt + (bill - 0.5) * 1.3 - lobe * 0.18);
          m *= 1.0 - smoothstep(0.8, 1.0, hgt + (bill - 0.5) * 0.6);
          // Lit on the sun side of each lobe, dark and dense at the root
          float lit = clamp(0.5 + (bill - 0.5) * 2.0 + sign(uSunDir.x) * cx / wdt * 0.6, 0.0, 1.0);
          // Billowing tops catch the dim sun and read lighter than the haze; the shaded side and the root stay brown-grey
          vec3 pc = mix(vec3(0.17, 0.155, 0.14), vec3(0.62, 0.6, 0.56), lit * (0.35 + 0.65 * hgt) * (0.6 + 0.4 * lobe));
          col = mix(col, mix(pc, atmos(d), 0.2 + 0.35 * (1.0 - hgt)), m * 0.9);
          // Incandescence at the vent lights the root of the column from below
          col += vec3(0.32, 0.09, 0.02) * exp(-abs(cx) * 9.0) * exp(-max(el, 0.0) * 28.0) * (0.6 + 0.4 * bill);
        }

        if (uPortalOpen > 0.005) {
          float pa = max(dot(d, normalize(uPortalPos)), 0.0);
          col += uAccent * 0.5 * pow(pa, 12.0) * uPortalOpen;
        }
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const sky = new Mesh(new SphereGeometry(650, 48, 32), skyMat);
  sky.renderOrder = 5;
  sky.frustumCulled = false;
  scene.add(sky);

  const LAVA_GLSL = /* glsl */ `
    vec2 vh22(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.xx + p3.yz) * p3.zy);
    }

    // Incandescence: t 0..1 spans dull red crust to yellow-white fresh lava
    vec3 blackbody(float t) {
      t = clamp(t, 0.0, 1.0);
      vec3 c = vec3(1.0, 0.075 + 0.58 * t * t, 0.008 + 0.3 * pow(t, 4.0));
      return c * (exp2(10.0 * t) - 1.0) * (36.0 / 1023.0);
    }

    float lineNoise(vec2 p) { return abs(vnoise2(p) - 0.5); }

    // Value noise from the shared bilinear LUT: one fetch, so far cheaper to compile than vnoise2 at many call sites
    float lnoise(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return textureLod(uNoiseLUT, (i + f + 0.5) / 256.0, 0.0).r;
    }

    // Polygonal crack network: distance to the nearest Voronoi edge (F2 - F1)
    float crackNet(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      float d1 = 9.0, d2 = 9.0;
      for (int y = -uOne; y <= uOne; y++) {
        for (int x = -uOne; x <= uOne; x++) {
          vec2 o = vec2(float(x), float(y));
          vec2 r = o + 0.1 + 0.8 * vh22(i + o + 91.0) - f;
          float d = dot(r, r);
          if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
        }
      }
      return sqrt(d2) - sqrt(d1);
    }

    // Inflated pillows: distance to the nearest seam and the direction away from the pillow's centre
    float pillow(vec2 p, out vec2 dir) {
      vec2 i = floor(p), f = fract(p);
      float d1 = 9.0, d2 = 9.0;
      vec2 r1 = vec2(0.0);
      for (int y = -uOne; y <= uOne; y++) {
        for (int x = -uOne; x <= uOne; x++) {
          vec2 o = vec2(float(x), float(y));
          vec2 r = f - o - 0.1 - 0.8 * vh22(i + o + 53.0);
          float d = dot(r, r);
          if (d < d1) { d2 = d1; d1 = d; r1 = r; } else if (d < d2) d2 = d;
        }
      }
      dir = r1 / max(sqrt(d1), 1e-3);
      return sqrt(d2) - sqrt(d1);
    }

    // Crust rafts: lanes slide at their own speed, plates are Voronoi cells inside them
    vec3 lavaPlates(float a, float s, float hw, float speed, out vec2 puv) {
      float LW = 2.9 * uPlate;
      float CL = 3.8 * uPlate;
      float li = floor(a / LW);
      float d1 = 1e4, d2 = 1e4, id = 0.0;
      puv = vec2(0.0);
      for (int di = -uOne; di <= uOne; di++) {
        float lane = li + float(di);
        float ac = (lane + 0.5) * LW;
        float v = speed * max(1.0 - (ac * ac) / (hw * hw), 0.04);
        float off = uTime * v;
        float sl = s - off;
        // Rafts differ in length from lane to lane
        float cl = CL * (0.6 + 0.8 * fract(sin(lane * 12.9898) * 43758.5453));
        float cj = floor(sl / cl);
        for (int dj = -uOne; dj <= uOne; dj++) {
          vec2 cell = vec2(lane, cj + float(dj));
          vec2 hs = vh22(cell + 17.0);
          vec2 pt = vec2((cell.x + 0.12 + 0.76 * hs.x) * LW, (cell.y + 0.12 + 0.76 * hs.y) * cl);
          vec2 r = vec2(a, sl) - pt;
          float d = length(r * vec2(1.0, 0.75)) * (0.85 + 0.3 * hs.y);
          if (d < d1) { d2 = d1; d1 = d; id = fract(hs.x * 13.7 + hs.y * 7.1); puv = vec2(a, sl) + hs * 50.0; }
          else if (d < d2) d2 = d;
        }
      }
      return vec3(d2 - d1, id, d1);
    }

    // Surface of the lava channel: dark crust rafts, molten lava open in the tears between them; returns emission
    vec3 lavaRiver(float ax, float wz, float hw, float fw, out vec3 N, out vec3 alb, out float rough) {
      vec2 wq = vec2(ax, wz);
      float wn1 = vnoise2(wq * 0.45), wn2 = vnoise2(wq * vec2(1.7, 1.3) + 3.0);
      vec2 warp = vec2(wn1 - 0.5 + (wn2 - 0.5) * 0.6, wn2 - 0.5 + (wn1 - 0.5) * 0.5);
      vec2 puv;
      vec3 pl = lavaPlates(ax + warp.x * 1.2, wz + warp.y * 1.6, hw, uLavaSpeed, puv);
      float cen = 1.0 - clamp(abs(ax) / hw, 0.0, 1.0);
      float bank = 1.0 - smoothstep(0.08, 0.45, cen);
      // Tear width: wide where the middle lanes shear, pinching out toward the banks and along each edge
      float wv = vnoise2(puv * 0.5) * 0.7 + vnoise2(puv * 1.9 + 2.0) * 0.3;
      // Most plate joints stay shut and dark; only the sheared ones tear open
      float tear = smoothstep(0.3, 0.8, wv);
      float wC = (0.012 + 0.5 * cen * cen * (1.0 - uCrust)) * tear * uPlate;
      float edge = pl.x;
      float open = 1.0 - smoothstep(wC * 0.45, wC + 0.001 + 0.02 * tear, edge);
      // Open pools where a plate has foundered near the centreline
      float pool = smoothstep(0.86, 0.93, pl.y + cen * 0.12 - uCrust * 0.2) * smoothstep(0.3, 0.7, cen);
      open = max(open, pool * smoothstep(0.1, 0.4, edge * 2.0 + wv * 0.3));
      vec2 sv = puv * vec2(1.4, 0.22);
      float streak = vnoise2(sv) * 0.6 + vnoise2(sv * 2.9 + 3.0) * 0.4;
      // Molten surface: hotter streaks where it shears, wrinkled films of chilled skin drifting on it
      float film = smoothstep(0.45, 0.85, vnoise2(puv * vec2(0.7, 0.18) + 5.0) * 0.6 + streak * 0.4);
      // Pools: a hot yellow-orange core under drifting rafts of darker skin, no thin rings
      float skinP = smoothstep(0.42, 0.62, vnoise2(puv * 0.4 + 11.0) * 0.7 + vnoise2(puv * 1.6) * 0.3);
      float Tm = mix(0.31 + 0.22 * streak * streak + 0.08 * cen * cen - 0.14 * film * (1.0 - streak * 0.5),
                     0.41 + 0.08 * streak - 0.22 * skinP, pool);
      // Crust: chilled black, red-hot only where a tear has opened and in a finer network of cracks inside each raft
      float rim = (1.0 - smoothstep(wC, wC * 1.6 + 0.05 + 0.08 * cen, edge)) * tear;
      float fineF = 1.0 - smoothstep(0.08, 0.25, fw);
      float fineCrk = 0.0;
      if (fineF > 0.0) {
        float net = crackNet(puv * 0.85 + warp * 1.5);
        float keep = smoothstep(0.45, 0.7, vnoise2(puv * 1.3 + 9.0) * 0.7 + wv * 0.3);
        fineCrk = (1.0 - smoothstep(0.0, 0.035 + 0.05 * keep + fw * 0.5, net)) * keep * fineF;
      }
      float solid = 1.0 - open;
      float Tc = 0.04 + 0.22 * rim * rim + 0.27 * fineCrk * (0.5 + 0.5 * cen) + 0.03 * pl.y;
      float T = mix(Tc, Tm, open);
      // Beyond the fine cracks' range their glow stays as a dull mottle on each raft
      float crkAvg = (1.0 - fineF) * solid * smoothstep(0.3, 0.75, lnoise(puv * 0.6 + 4.0) * 0.6 + wv * 0.4) * (0.5 + 0.5 * cen);
      vec4 pt = texture2D(uGround, puv * 0.25);
      N = normalize(mix(vec3(0.0, 1.0, 0.0), vec3((pt.r * 2.0 - 1.0) * 1.1, 1.0, (pt.g * 2.0 - 1.0) * 1.1), solid));
      alb = vec3(0.028, 0.026, 0.026) * (0.5 + 1.0 * pt.b) * solid;
      rough = mix(0.4, 0.55, solid);
      vec3 e = blackbody(T) + blackbody(0.3) * 0.12 * crkAvg;
      // The hottest lava reads yellow-orange rather than peach once tonemapped
      e.g *= 1.0 + 0.9 * smoothstep(0.34, 0.5, T);
      return e * uLavaAmt;
    }
  `;

  // 2. Terrain
  const floorGeo = new PlaneGeometry(940, 660, lowQ ? 160 : 240, lowQ ? 130 : 190);
  floorGeo.rotateX(-Math.PI / 2);
  {
    // Denser columns of vertices near the flight path
    const pos = floorGeo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const ux = pos.getX(i) / 470.0;
      pos.setX(i, Math.sign(ux) * (Math.abs(ux) * 0.5 + ux * ux * 0.5) * 470.0);
    }
    pos.needsUpdate = true;
  }
  const floorRows = lowQ ? 130 : 190;
  const floorMat = new ShaderMaterial({
    defines: DEFINES,
    uniforms: {
      ...U,
      uGround: { value: aaMap },
      uRubble: { value: aaMap },
      uTile: { value: 5.0 },
      uNStr: { value: 1.0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying vec3 vN;
      varying float vSun;
      varying vec3 vZone;
      uniform float uShadowAmt;
      uniform float uShadowCov;
      uniform float uShadowBase;
      ${NOISE_GLSL}
      ${COMMON_GLSL}
      ${HEIGHT_GLSL}

      void main() {
        const float cellZ = 660.0 / ${floorRows.toFixed(1)};
        vec3 p = position;
        p.z += mod(uTravelZ, cellZ) - 300.0;
        vec2 w = vec2(p.x, p.z - uTravelZ);
        // Normal taps span about one vertex spacing (which grows away from the path), so the far hills don't facet
        float eps = 0.9 + abs(p.x) * 0.01 + max(-p.z, 0.0) * 0.003;
        gDetail = 1.0 - smoothstep(50.0, 220.0, abs(p.x));
        vec2 sdir = normalize(uSunDir.xz + vec2(1e-4));
        float tanE = uSunDir.y / max(length(uSunDir.xz), 0.05);
        float h0 = 0.0, hx = 0.0, hz = 0.0, sun = 1.0;
        vec3 zone = vec3(0.5, 0.5, 0.0);
        for (int i = 0; i < 6 * uOne; i++) {
          if (i >= 3 && uSunDir.y < 0.0) break;
          float dd = i == 3 ? 7.0 : (i == 4 ? 20.0 : 48.0);
          vec2 o = i == 1 ? vec2(eps, 0.0) : (i == 2 ? vec2(0.0, eps) : (i >= 3 ? sdir * dd : vec2(0.0)));
          float lv;
          vec3 zn;
          float hh = terrainH(w + o, lv, zn);
          if (i == 0) { h0 = hh; zone = zn; }
          else if (i == 1) hx = hh;
          else if (i == 2) hz = hh;
          else sun = min(sun, clamp((h0 + tanE * dd - hh) / (0.12 * dd + eps) + 0.5, 0.0, 1.0));
        }
        p.y = h0;
        // Cloud shadows drifting over the ground
        if (uShadowAmt > 0.0) {
          vec2 cp = w + uSunDir.xz / max(uSunDir.y, 0.12) * (uShadowBase - h0) + uWind * uTime * 6.0 + uSeedOff * 3.0;
          sun *= 1.0 - uShadowAmt * smoothstep(0.88 - uShadowCov, 1.15 - uShadowCov, fbm2(cp * 0.00055));
        }
        vN = normalize(vec3(h0 - hx, eps, h0 - hz));
        vSun = sun;
        vZone = zone;
        vWuv = w;
        vec4 wp = modelMatrix * vec4(p, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform sampler2D uGround;
      uniform sampler2D uRubble;
      uniform float uTile;
      uniform float uNStr;
      uniform float uCrust;
      uniform float uBreak;
      uniform float uMoss;
      uniform float uLavaSpeed;
      uniform float uPlate;
      uniform float uSnow;
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying vec3 vN;
      varying float vSun;
      varying vec3 vZone;
      ${NOISE_GLSL}
      ${COMMON_GLSL}
      ${LAVA_GLSL}

      // Glowing line of width lw on a line-noise field: widened and dimmed to the pixel footprint, then its mean, so it never pops
      float aaLine(float ln, float lw, float fw, float f0, float f1) {
        float wd = clamp(fwidth(ln) * 1.5, lw, 0.2);
        return mix((1.0 - smoothstep(0.0, wd, ln)) * lw / wd, lw * 1.75, smoothstep(f0, f1, fw));
      }

      void main() {
        vec3 P = vWorldPos;
        vec2 w = vWuv;
        vec3 V = normalize(cameraPosition - P);
        float dist = length(P - cameraPosition);
        float fw = max(length(fwidth(w)), 1e-4);
        vec3 bn = normalize(vN);

        float wz = w.y;
        float rc = riverC(wz);
        float ax = w.x - rc;
        float adx = abs(ax);
        float hw = riverHW(wz);
        #ifndef LOW_Q
        // Heat shimmer: air rising off the active flow bends the view of the ground beyond it
        if (uStyleW.y > 0.5 && dist > 12.0) {
          vec2 sq = vec2(dot(P.xz, normalize(vec2(V.z, -V.x) + 1e-4)) * 0.9, P.y * 2.5 - uTime * 3.0);
          float hot = exp(-max(adx - hw, 0.0) * 0.05) * smoothstep(12.0, 40.0, dist) * (1.0 - smoothstep(0.3, 0.7, V.y));
          w += (vec2(lnoise(sq), lnoise(sq * 1.3 + 7.0)) - 0.5) * dist * 0.004 * hot;
        }
        #endif
        float elev = P.y + 13.0;
        float zn = lnoise(w * 0.021 + uSeedOff * 0.1);
        float zn2 = lnoise(w * 0.13 + 4.0);
        float valleyF = 1.0 - smoothstep(60.0, 160.0, adx);
        float talus = vZone.z;
        float slope = clamp(1.0 - bn.y, 0.0, 1.0);

        // Relief map at four scales and rotations, so its tile never lines up
        vec4 g1 = texture2D(uGround, w / uTile);
        vec4 g2 = texture2D(uGround, mat2(0.8, -0.6, 0.6, 0.8) * w / (uTile * 3.7) + 0.37);
        vec4 g3 = texture2D(uGround, mat2(-0.5, 0.866, -0.866, -0.5) * w / (uTile * 0.31) + 0.71);
        vec4 g4 = texture2D(uGround, mat2(0.6, 0.8, -0.8, 0.6) * w / (uTile * 14.0) + 0.13);
        // Steep faces take the near scales from the side, so they don't smear down the slope
        float stp = smoothstep(0.32, 0.6, slope);
        #ifndef LOW_Q
        if (stp > 0.01) {
          vec2 suv = vec2(dot(w, normalize(vec2(-bn.z, bn.x) + 1e-4)), P.y * 1.2);
          g1 = mix(g1, texture2D(uGround, suv / uTile), stp);
          g2 = mix(g2, texture2D(uGround, suv / (uTile * 3.7) + 0.37), stp);
        }
        #endif
        float fineF = 1.0 - smoothstep(0.004, 0.015, fw);
        float kLarge = 1.0 - uStyleW.z * 0.8;
        vec2 tn = (g1.rg * 2.0 - 1.0) + ((g2.rg * 2.0 - 1.0) * 0.8 + (g4.rg * 2.0 - 1.0) * 0.6) * kLarge + (g3.rg * 2.0 - 1.0) * 0.5 * fineF * (1.0 - uStyleW.x * 0.6);
        float th = g1.b * 0.5 + g2.b * 0.35 + g3.b * 0.15;
        float cav = g1.a * 0.45 + g2.a * 0.4 + mix(0.5, g3.a, fineF) * 0.15;
        float ao = clamp(0.3 + cav * 1.4, 0.0, 1.0);

        vec3 alb;
        float rough = 0.85;
        float f0 = 0.04;
        float nAmt = uNStr;
        float selfSh = 1.0;
        vec3 emis = vec3(0.0);
        vec3 extraLight = vec3(0.0);
        vec2 extraGrad = vec2(0.0);
        // One toe (Hawaii) or clast (ash) per cell, kept inside it so one lookup finds it
        vec4 bc = vec4(9.0);
        vec2 bcW = vec2(9.0);
        float bcHas = 0.0;
        float cs = mix(1.6, 7.0, uStyleW.y);
        if (uStyleW.x < 0.5 && fw < mix(0.3, 0.45 * cs, uStyleW.y)) {
          vec2 cell = floor(w / cs);
          vec2 h1 = vh22(cell + 41.0), h2 = vh22(cell + 7.7);
          float r = mix(mix(0.04, 0.5, uStyleW.y), mix(0.5, 1.9, uStyleW.y), h2.x * h2.x);
          vec2 ctr = (cell + 0.5) * cs + (h1 - 0.5) * (cs - 3.2 * r);
          float ang = h1.x * 6.283;
          vec2 lp = mat2(cos(ang), sin(ang), -sin(ang), cos(ang)) * (w - ctr) / r;
          bc = vec4(lp * vec2(1.0, 1.0 + 0.6 * uStyleW.y), r, h2.y);
          bcW = (w - ctr) / r;
          bcHas = 1.0 - smoothstep(0.35, 1.1, fw / r);
        }

        if (uStyleW.x > 0.5) {
          // Aa: black clinker in big tonal blotches, rusty oxidised crusts, grey-green woolly moss on older ground
          alb = vec3(0.034, 0.033, 0.033) * (0.35 + 1.5 * th);
          alb *= 0.7 + 0.6 * lnoise(w * 0.23 + 2.0);
          alb = mix(alb, vec3(0.07, 0.042, 0.032), smoothstep(0.6, 0.85, zn2) * 0.55);
          float older = clamp(smoothstep(hw + 15.0, hw + 50.0, adx) + smoothstep(4.0, 14.0, elev), 0.0, 1.0);
          float moss = smoothstep(0.32, 0.5, zn * 0.55 + vZone.y * 0.45 + (g4.b - 0.5) * 0.3) * uMoss * older;
          moss = max(moss, smoothstep(0.2, 0.6, talus) * uMoss * 0.7);
          moss *= smoothstep(0.3, 0.65, bn.y) * smoothstep(0.15, 0.45, th + 0.15);
          vec3 mossCol = mix(vec3(0.075, 0.09, 0.05), vec3(0.19, 0.21, 0.125), smoothstep(0.3, 0.75, th + zn2 * 0.3));
          alb = mix(alb, mossCol, moss);
          alb = mix(alb, vec3(0.06, 0.058, 0.055) * (0.6 + 0.8 * th), talus * (1.0 - moss));
          nAmt *= 1.0 - moss * 0.6;
          ao = mix(ao, 0.6 + 0.4 * ao, moss);
          rough = mix(0.75, 0.95, moss);
          // Hot cracks in the fresh levees beside the channel
          float hotZone = exp(-max(adx - hw, 0.0) * 0.5) * smoothstep(0.4, 0.7, zn2) * smoothstep(0.75, 0.92, bn.y);
          float crk = aaLine(lineNoise(w * 0.7 + 3.0), 0.015, fw, 0.25, 0.9);
          emis += blackbody(0.34 + 0.1 * zn2) * crk * hotZone * uLavaAmt * smoothstep(0.5, 0.2, th);
        } else if (uStyleW.y > 0.5) {
          // Pahoehoe: dark glassy charcoal skin on fresh lobes, older flows weathered brown-black
          float fresh = smoothstep(0.3, 0.55, zn + (vZone.y - 0.5) * 0.7) * valleyF * (1.0 - smoothstep(3.0, 8.0, elev));
          vec3 silver = vec3(0.022, 0.0235, 0.028) * (0.5 + 1.0 * th);
          vec3 old = mix(vec3(0.02, 0.02, 0.021), vec3(0.034, 0.031, 0.028), smoothstep(0.4, 0.7, zn2 * 0.5 + vZone.x * 0.5)) * (0.55 + 0.9 * th);
          alb = mix(old, silver, fresh);
          alb *= 0.7 + 0.6 * lnoise(w * 0.011 + 4.0);
          // Billowy pillows 2-4 m across with dark seams between them
          float lobeF = 1.0 - smoothstep(0.06, 0.25, fw * 0.35);
          // Flow units of differing age: some still glassy, some dulled, so the mid-ground keeps its tonal breakup
          float unitG = lnoise(w * 0.045 + 13.0);
          float glossP = unitG;
          alb *= 1.0 - 0.3 * (1.0 - lobeF) * smoothstep(0.35, 0.8, lnoise(w * 0.07 + 6.0)) * fresh;
          if (lobeF > 0.0) {
            vec2 wq = vec2(lnoise(w * 0.09), lnoise(w * 0.09 + 7.0)) + vec2(lnoise(w * 0.31 + 3.0), lnoise(w * 0.31 + 9.0)) * 0.35;
            vec2 lq = w * 0.22 + (wq - 0.67) * 2.6;
            vec2 ld;
            float le = pillow(lq, ld);
            // Only some seams show: elsewhere the lobes have welded into one sheet
            float keep = smoothstep(0.38, 0.6, lnoise(lq * 1.7 + 4.0)) * lobeF * (1.0 - talus);
            float bulge = 1.0 - smoothstep(0.0, 0.35, le);
            // Seams pinch and widen, with chipped edges
            float sw = 0.012 + 0.07 * pow(lnoise(lq * 2.3 + 1.0), 2.0);
            float seamL = (1.0 - smoothstep(0.0, sw + fw * 0.3, le + (lnoise(lq * 9.0) - 0.5) * 0.04 * lobeF)) * keep;
            glossP = mix(unitG, lnoise(lq * 0.9 + 2.0), lobeF * 0.6);
            extraGrad += ld * bulge * bulge * 0.45 * keep;
            alb *= 1.0 - 0.45 * seamL;
            ao *= 1.0 - 0.4 * seamL - 0.15 * bulge * keep;
          }
          alb = mix(alb, vec3(0.045, 0.042, 0.04) * (0.6 + 0.8 * th), talus);
          // Glassy skin: sharp glints in small crazed patches, rough everywhere else
          float near = 1.0 - smoothstep(0.012, 0.06, fw);
          // Beyond the resolvable glints, fresh skin keeps a faint silver sheen at grazing angles
          rough = mix(0.78, mix(0.68, 0.45, smoothstep(0.4, 0.72, glossP)), fresh * (1.0 - near) * (1.0 - talus));
          if (near * fresh > 0.0) {
            float glass = smoothstep(0.6, 0.75, lnoise(w * 5.0 + 5.0) * 0.5 + g3.b * 0.5) * fresh * (1.0 - talus);
            glass *= (1.0 - (1.0 - smoothstep(0.0, 0.1, lineNoise(w * 11.0)))) * near;
            rough = mix(rough, 0.12, glass);
            f0 = mix(0.04, 0.06, glass);
          }
          // Ropy folds arcing across the flow in patches near the camera
          float ropeZone = smoothstep(0.45, 0.6, lnoise(w * 0.09 + 21.0)) * fresh * (1.0 - smoothstep(0.025, 0.07, fw)) * (1.0 - talus);
          if (ropeZone > 0.0) {
            float arc = w.y + 0.08 * pow(ax - floor(ax / 9.0) * 9.0 - 4.5, 2.0) + 1.5 * lnoise(w * 0.25);
            float rph = arc * 22.0 + 4.0 * lnoise(w * 0.7);
            extraGrad += vec2(0.0, cos(rph) * 0.55) * ropeZone;
            alb *= 1.0 - 0.3 * ropeZone * smoothstep(0.3, 1.0, -sin(rph));
          }
          // Breakouts: incandescent toes along the active corridor, cored hot and skinned over at the rim
          float actv = smoothstep(hw + 14.0, hw * 0.2, adx + (zn2 - 0.5) * 12.0);
          float prob = mix(0.05, 0.42, actv) * (1.7 - uBreak) * valleyF * (1.0 - talus) * (1.0 - smoothstep(3.0, 6.0, elev));
          if (bc.w < prob && bcHas > 0.0) {
            // Lumpy toe outline, a hot core off to one side, silver skin crazed over the rest
            float rr = length(bc.xy - vec2(0.25, 0.0)) * 0.85 + (lnoise(w * 1.4 + bc.w * 30.0) - 0.5) * 0.7 + (lnoise(w * 4.5) - 0.5) * 0.18;
            float inT = 1.0 - smoothstep(0.88, 1.0, rr);
            float core = 1.0 - smoothstep(0.0, 0.9, length(bc.xy + vec2(0.35, 0.0)) + (lnoise(w * 2.2 + 3.0) - 0.5) * 0.6);
            float crk = 1.0 - smoothstep(0.0, 0.05 + fw * 0.5, lineNoise(w * 4.0 / max(bc.z, 0.6) + bc.w * 40.0));
            float skin = smoothstep(0.15, 0.75, rr - core * 0.6) * (1.0 - crk * 0.85);
            float T = mix(0.38, 0.52, core) * (1.0 - skin) + 0.16 * skin;
            emis += blackbody(T) * inT * bcHas * uLavaAmt;
            float rind = smoothstep(0.8, 1.0, rr) * (1.0 - smoothstep(1.0, 1.3, rr));
            extraGrad += bc.xy * 0.9 * smoothstep(1.3, 0.5, rr) * bcHas;
            alb = mix(alb, mix(vec3(0.02, 0.02, 0.022), vec3(0.07, 0.072, 0.08), skin), max(inT, rind) * bcHas);
            rough = mix(rough, mix(0.3, 0.2, skin), max(inT, rind) * bcHas);
            extraLight += uLavaRad * exp(-rr * rr * 1.2) * 0.5 * bcHas;
          }
          // Unresolved toes: an energy-matched glowing dot, then the mean over cells, so they never pop
          if (bcHas < 1.0) {
            const vec3 TOE_E = vec3(0.69, 0.117, 0.0124);
            float avgF = smoothstep(0.12 * cs, 0.4 * cs, fw);
            float dotE = 0.0;
            if (bc.w < prob && avgF < 1.0) {
              float Rd = clamp(1.8 * fw, 1.2 * bc.z, 0.45 * cs);
              float x2 = dot(bcW, bcW) * bc.z * bc.z / (Rd * Rd);
              float pr = max(1.0 - x2, 0.0);
              dotE = pr * pr * 0.955 * bc.z * bc.z / (Rd * Rd);
            }
            emis += TOE_E * mix(dotE, prob * 1.11 / (cs * cs), avgF) * (1.0 - bcHas) * uLavaAmt;
          }
        } else {
          // Tephra: grey ash, darker drifts, rippled only on flats and windward slopes, dark clasts and buried outcrops
          alb = mix(vec3(0.14, 0.138, 0.135), vec3(0.29, 0.285, 0.275), smoothstep(0.2, 0.8, zn * 0.6 + g2.b * 0.4));
          alb = mix(alb, vec3(0.085, 0.083, 0.08), smoothstep(0.5, 0.8, lnoise(w * 0.016 + 2.0) * 0.7 + zn2 * 0.3) * 0.65);
          alb *= 0.8 + 0.4 * g1.a;
          vec2 wd = vec2(0.83, 0.56);
          float lee = max(dot(bn.xz, wd), 0.0);
          alb *= 1.0 - 0.3 * smoothstep(0.05, 0.3, lee);
          float ripM = 1.0 - smoothstep(0.1, 0.28, slope + lee * 1.5);
          nAmt *= mix(0.15, 1.0, ripM);
          vec2 gd = normalize(bn.xz + vec2(1e-4));
          vec2 perp = vec2(-gd.y, gd.x);
          float ph = dot(w, perp) * 1.3 + 6.0 * lnoise(w * 0.06);
          float rill = 1.0 - abs(sin(ph));
          float rillAmt = smoothstep(0.05, 0.3, slope) * (1.0 - smoothstep(0.05, 0.25, fw));
          extraGrad = perp * 6.0 * pow(rill, 5.0) * sign(sin(ph)) * cos(ph) * 1.3 * 0.25 * rillAmt;
          alb *= 1.0 - pow(rill, 6.0) * rillAmt * 0.25;
          // Outcrops of old lava showing through the ash, mantled where they face up
          float rock = smoothstep(0.66, 0.76, lnoise(w * 0.03 + 8.0) * 0.6 + lnoise(w * 0.13) * 0.25 + slope * 0.7 + g2.b * 0.15);
          rock *= 1.0 - smoothstep(0.75, 0.95, bn.y) * 0.7;
          alb = mix(alb, vec3(0.045, 0.043, 0.042) * (0.5 + 1.2 * th), rock);
          nAmt = mix(nAmt, 1.6, rock);
          rough = 0.95;
          // Lapilli and bombs with their own shadows
          if (bcHas > 0.0 && bc.w < 0.45 * smoothstep(0.25, 0.6, zn2 * 0.6 + lnoise(w * 0.05 + 6.0) * 0.4)) {
            vec2 ab = abs(bc.xy);
            float rr = mix(length(bc.xy), max(ab.x, ab.y) * 0.8 + min(ab.x, ab.y) * 0.45, step(0.5, fract(bc.w * 9.1))) + (lnoise(w * 7.0) - 0.5) * 0.25;
            float inC = 1.0 - smoothstep(0.88, 1.0, rr);
            vec2 sd = normalize(uSunDir.xz + 1e-4) * 0.9 / max(uSunDir.y, 0.25);
            float shd = (1.0 - smoothstep(0.85, 1.1, length(bcW + sd * 0.6))) * (1.0 - inC);
            // A rounded top that catches the sun, a little ash banked on its upwind side
            float drift = (1.0 - smoothstep(0.9, 1.5, length(bcW + vec2(0.83, 0.56) * 0.9))) * (1.0 - inC);
            alb = mix(alb, vec3(0.06, 0.057, 0.054) * (0.6 + 0.8 * g3.b) * (0.75 + 0.9 * clamp(dot(bcW, normalize(uSunDir.xz + 1e-4)), 0.0, 1.0)), inC * bcHas);
            extraGrad += (bcW * 2.2 * inC - vec2(0.83, 0.56) * 0.5 * drift) * bcHas;
            shd *= 1.0 - drift;
            selfSh *= 1.0 - shd * bcHas * 0.85;
            ao *= 1.0 - (1.0 - smoothstep(1.0, 1.2, rr)) * (1.0 - inC) * 0.25 * bcHas;
          }
        }

        // Large patches of lighter and darker ground
        float macroA = lnoise(w * 0.006 + 11.0) * 0.6 + lnoise(w * 0.023 + 5.0) * 0.4;
        alb *= 0.72 + 0.56 * macroA * (0.7 + 0.6 * g4.b);

        // Hillsides: stacked lava strata on the steep parts, scree below, snow on Icelandic tops
        float steep = smoothstep(0.25, 0.55, 1.0 - bn.y) * (1.0 - valleyF * 0.7);
        if (steep > 0.01) {
          float strat = fract(P.y * 0.11 + lnoise(w * 0.01) * 2.0);
          float band = smoothstep(0.0, 0.1, strat) * smoothstep(1.0, 0.8, strat);
          vec3 rockC = mix(vec3(0.05, 0.045, 0.042), vec3(0.11, 0.1, 0.09), lnoise(vec2(P.y * 0.3, w.x * 0.01))) * (0.6 + 0.5 * band);
          rockC = mix(rockC, vec3(0.2, 0.19, 0.175), uStyleW.z * 0.8 * (1.0 - steep * 0.4));
          rockC *= mix(vec3(1.0), vec3(0.8, 0.68, 0.58), uStyleW.y);
          alb = mix(alb, rockC * (0.7 + 0.6 * th), steep);
          nAmt = mix(nAmt, 1.2, steep);
        }
        float cD = cliffDist(wz, ax < 0.0 ? -1.0 : 1.0);
        if (uColumns > 0.5 && adx > cD - 30.0 && adx < cD + 70.0) {
          float D = cD;
          float side = ax < 0.0 ? -1.0 : 1.0;
          // Plateau ends at gaps in the cliff: the same columns, seen end-on across the slope
          // The coarse far mesh softens the faces, so the slope test relaxes with distance
          float farC = smoothstep(120.0, 350.0, dist);
          float colF = smoothstep(D, D + 4.0, adx) * (1.0 - smoothstep(D + 55.0, D + 70.0, adx)) * smoothstep(mix(0.4, 0.16, farC), mix(0.62, 0.36, farC), slope) * smoothstep(3.0, 6.0, elev);
          if (colF > 0.01) {
            vec2 gd = normalize(bn.xz + 1e-4);
            vec2 gp = vec2(-gd.y, gd.x);
            float cu = dot(w, gp) / 1.35 + 0.3 * lnoise(vec2(P.y * 0.15, wz * 0.05));
            float fu = fract(cu);
            // Columns too fine for the pixel average out; groups of them keep their own tone and lean of facet
            float res = 1.0 - smoothstep(0.3, 0.8, fwidth(cu));
            float hcol = mix(0.5, fract(sin(floor(cu) * 91.7 + side * 3.1) * 4375.85), res);
            float grp = lnoise(vec2(cu * 0.22, side * 3.0)) * 0.65 + lnoise(vec2(cu * 0.07, P.y * 0.02)) * 0.35;
            float groove = (1.0 - smoothstep(0.0, 0.1 + fw * 0.8, min(fu, 1.0 - fu))) * res;
            float jn = fract(P.y * (1.2 + hcol) + hcol * 7.0);
            float joint = (1.0 - smoothstep(0.0, 0.04 + fw, abs(jn - 0.5) - 0.46)) * step(0.5, fract(hcol * 7.3 + floor(P.y * (1.2 + hcol)) * 0.37)) * res;
            extraGrad += gp * ((fu - 0.5) * 1.6 * (1.0 - smoothstep(0.05, 0.2, fw)) + (grp - 0.5) * 1.4 + (hcol - 0.5) * 0.6) * colF;
            // Weathering streaks run down the face
            float stk = lnoise(vec2(cu * 0.6, P.y * 0.04));
            alb = mix(alb, vec3(0.058, 0.061, 0.066) * (0.7 + 0.5 * hcol) * (0.6 + 0.8 * grp) * (0.8 + 0.4 * stk) * (1.0 - 0.6 * groove) * (1.0 - 0.5 * joint), colF);
            ao *= 1.0 - (0.6 * groove + 0.35 * (1.0 - res) * (1.0 - grp)) * colF;
          }
          // Talus: blocky rubble, with broken column segments lying in it
          if (talus > 0.05) {
            vec4 rb = texture2D(uRubble, w / 3.0 + 0.5);
            float rbA = talus * (1.0 - smoothstep(0.1, 0.4, fw));
            extraGrad += (rb.rg * 2.0 - 1.0) * 0.9 * rbA;
            alb *= mix(1.0, 0.55 + 0.9 * rb.b, rbA);
            ao *= mix(1.0, 0.35 + 1.3 * rb.a, rbA);
          }
          if (talus > 0.05 && fw < 0.2) {
            vec2 cell = floor(w / 3.2);
            vec2 h1 = vh22(cell + 13.0), h2 = vh22(cell + 29.0);
            float rad = 0.3 + 0.25 * h1.y;
            float fade = 1.0 - smoothstep(0.2, 0.6, fw / rad);
            if (h2.y < talus * 0.9 * smoothstep(0.35, 0.65, lnoise(w * 0.12 + 3.0)) && fade > 0.0) {
              float ang = h1.x * 6.283;
              vec2 ax1 = vec2(cos(ang), sin(ang));
              vec2 rel = w - (cell + 0.5) * 3.2 - (h2 - 0.5) * 0.5;
              float len = 0.4 + 0.75 * h2.x;
              float along = dot(rel, ax1);
              float across = dot(rel, vec2(-ax1.y, ax1.x)) / rad;
              float inF = (1.0 - smoothstep(0.85, 1.0, abs(across))) * (1.0 - smoothstep(len - 0.04, len, abs(along)));
              // Three facets of a hexagonal prism lying on its side, a flat broken end
              float facet = clamp(floor((across + 1.0 + (h1.x - 0.5) * 0.6) * 1.5), 0.0, 2.0) - 1.0 + (h1.x - 0.5) * 0.8;
              float endF = smoothstep(len - 0.2, len - 0.06, abs(along));
              vec2 tilt = vec2(-ax1.y, ax1.x) * facet * 1.1 * (1.0 - endF) + ax1 * sign(along) * endF * 1.5;
              vec2 sd = normalize(uSunDir.xz + 1e-4) * 1.2 * rad / max(uSunDir.y, 0.2);
              vec2 rs = rel + sd;
              float shd = (1.0 - smoothstep(0.8, 1.0, abs(dot(rs, vec2(-ax1.y, ax1.x)) / rad))) * (1.0 - smoothstep(len - 0.1, len + 0.1, abs(dot(rs, ax1)))) * (1.0 - inF);
              extraGrad += tilt * inF * fade;
              alb = mix(alb, vec3(0.032, 0.034, 0.038) * (0.7 + 0.6 * th) * mix(1.0, 1.4, endF), inF * fade);
              selfSh *= 1.0 - shd * fade * 0.85;
              ao *= 1.0 - 0.35 * (1.0 - smoothstep(1.0, 1.6, abs(across))) * (1.0 - inF) * fade * (1.0 - smoothstep(len, len + 0.3, abs(along)));
            }
          }
        }
        // Rills and gullies streaking the hill flanks
        if (valleyF < 0.99 && slope > 0.08) {
          vec2 gd = normalize(bn.xz + vec2(1e-4));
          float rl = 1.0 - abs(sin(dot(w, vec2(-gd.y, gd.x)) * 0.25 + 7.0 * lnoise(w * 0.018)));
          float rlAmt = smoothstep(0.08, 0.3, slope) * (1.0 - valleyF);
          alb *= 1.0 - pow(rl, 4.0) * rlAmt * mix(0.3, 0.5, uStyleW.z);
          ao *= 1.0 - pow(rl, 6.0) * rlAmt * 0.3;
        }
        // Scrub and ohia on the older Hawaiian slopes
        if (uStyleW.y > 0.5 && bn.y > 0.45 && valleyF < 0.99) {
          float scrub = smoothstep(0.45, 0.7, lnoise(w * 0.08) * 0.45 + zn * 0.35 + lnoise(w * 0.7) * 0.2) * (1.0 - valleyF * 0.85) * smoothstep(0.45, 0.8, bn.y);
          alb = mix(alb, mix(vec3(0.03, 0.045, 0.018), vec3(0.075, 0.07, 0.035), zn2) * (0.6 + 0.8 * th), scrub * 0.9);
        }
        float snow = uStyleW.x * uSnow * smoothstep(55.0, 85.0, elev + (zn - 0.5) * 40.0) * smoothstep(0.45, 0.75, bn.y + th * 0.2);
        snow *= smoothstep(0.35, 0.55, lnoise(w * vec2(0.012, 0.05)) * 0.6 + zn2 * 0.4 + bn.y * 0.25);
        alb = mix(alb, vec3(0.75, 0.77, 0.8), snow);
        rough = mix(rough, 0.6, snow);

        vec3 N = normalize(bn + vec3(tn.x * nAmt + extraGrad.x, 0.0, tn.y * nAmt + extraGrad.y) * (1.0 - snow * 0.6));

        // Lava channel
        float lavaCov = 0.0;
        if (uLavaAmt > 0.01 && uStyleW.x > 0.5 && adx < hw + 3.0) {
          float edgeN = (lnoise(w * 0.35) - 0.5) * 2.4 + (lnoise(w * 1.3) - 0.5) * 0.8;
          float m = smoothstep(hw + 0.3, hw - 0.5, adx + edgeN) * smoothstep(-12.2, -12.8, P.y);
          if (m > 0.0) {
            vec3 lN;
            vec3 lAlb;
            float lRough;
            vec3 lEmis = lavaRiver(ax, wz, hw, fw, lN, lAlb, lRough);
            N = normalize(mix(N, lN, m));
            alb = mix(alb, lAlb, m);
            rough = mix(rough, lRough, m);
            f0 = mix(f0, 0.05, m);
            emis = mix(emis, lEmis, m);
            lavaCov = m;
            ao = mix(ao, 1.0, m);
          }
        }

        // Lighting: sun with terrain shadow, sky dome, ground bounce, lava glow
        vec3 L = uSunDir;
        float ndl = max(dot(N, L), 0.0);
        float sunVis = vSun * smoothstep(-0.03, 0.03, L.y) * selfSh;
        // Relief self-shadowing at grazing sun: cavities stay dark
        sunVis *= mix(1.0, smoothstep(0.15, 0.6, th + L.y * 0.6), (1.0 - lavaCov) * 0.6);
        vec3 Hh = normalize(L + V);
        float ndh = max(dot(N, Hh), 0.0);
        float ndv = max(dot(N, V), 1e-3);
        float a2 = max(pow(rough, 4.0), 1e-4);
        float dd = ndh * ndh * (a2 - 1.0) + 1.0;
        float D = a2 / (3.14159 * dd * dd);
        float F = f0 + (1.0 - f0) * pow(1.0 - max(dot(Hh, V), 0.0), 5.0);
        float vis = 0.5 / max(mix(2.0 * ndl * ndv, ndl + ndv, rough * rough), 1e-4);
        vec3 spec = uSunCol * min(D * F * vis, 8.0) * ndl * sunVis * (1.0 - rough * 0.85);
        vec3 lava = lavaLight(P, N) * (1.0 - lavaCov) * (uStyleW.x + uStyleW.y * 0.6);
        vec3 amb = uSkyAmb * (0.55 + 0.45 * N.y) * ao + uGroundAmb * (0.5 - 0.5 * N.y);
        vec3 col = alb * (uSunCol * ndl * sunVis + amb + lava + extraLight);
        vec3 R = reflect(-V, N);
        float Fv = f0 + (1.0 - f0) * pow(1.0 - ndv, 5.0);
        vec3 env = atmos(vec3(R.x, abs(R.y), R.z)) * Fv * pow(1.0 - rough, 3.0) * ao;
        col += spec + env + emis;

        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - P;
          float pd = length(toP);
          col += alb * uAccent * max(dot(N, toP / pd), 0.0) * 40.0 / (40.0 + pd * pd * 0.05) * uPortalOpen;
        }

        // Aerial perspective, denser near the ground
        vec3 rd = -V;
        float hAvg = max((cameraPosition.y + P.y) * 0.5 + 13.0, 0.0);
        float fog = 1.0 - exp(-dist * uFogDens * exp(-hAvg * 0.012));
        col = mix(col, atmos(rd), fog);
        col = mix(col, skyBehind(rd, atmos(rd)), farDissolve(P));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const floorMesh = new Mesh(floorGeo, floorMat);
  floorMesh.frustumCulled = false;
  scene.add(floorMesh);

  // 3. Columnar basalt cliffs: rows of hexagonal prisms along the valley walls, in sections
  function createHexPrism() {
    // Each vertex names its corner and face; the shader jitters corners per column and rebuilds the normals
    const pos = [], idx = [];
    const push = (y, c, i, u) => { pos.push(0, y, 0); idx.push(c, i, u, 0); };
    for (let i = 0; i < 6; i++) {
      const j = (i + 1) % 6;
      // y code: 0 bottom, 2 bevel ring, 3 top cap; aIdx = corner, face, across-face 0..1
      push(0, i, i, 0); push(2, j, i, 1); push(0, j, i, 1);
      push(0, i, i, 0); push(2, i, i, 0); push(2, j, i, 1);
      push(2, i, i + 6, 0); push(3, j, i + 6, 1); push(2, j, i + 6, 1);
      push(2, i, i + 6, 0); push(3, i, i + 6, 0); push(3, j, i + 6, 1);
      push(3, -1, 12, 0.5); push(3, j, 12, 1); push(3, i, 12, 0);
    }
    const g = new BufferGeometry();
    g.setAttribute("position", new Float32BufferAttribute(pos, 3));
    g.setAttribute("aIdx", new Float32BufferAttribute(idx, 4));
    return g;
  }
  const colGeo = createHexPrism();
  const PITCH = 1.35;
  const ROWS = lowQ ? 3 : 5;
  const perRow = Math.floor(LOOP / PITCH);
  const colCount = perRow * ROWS * 2;
  const colA = new Float32Array(colCount * 4); // side, row offset, base z, seed
  const colB = new Float32Array(colCount * 4); // height fraction, radius, yaw, lean
  {
    let ci = 0;
    for (let s = 0; s < 2; s++) {
      for (let r = 0; r < ROWS; r++) {
        for (let k = 0; k < perRow; k++) {
          const rnd = (o) => { const v = Math.sin(ci * 78.233 + o * 37.719) * 43758.5453; return v - Math.floor(v); };
          colA[ci * 4] = s === 0 ? 1 : -1;
          colA[ci * 4 + 1] = r * PITCH * 0.87 + (rnd(1) - 0.5) * 0.1;
          colA[ci * 4 + 2] = (k + (r % 2) * 0.5 + (rnd(7) - 0.5) * 0.08) * PITCH;
          colA[ci * 4 + 3] = rnd(8);
          const lo = [0.88, 0.92, 0.95, 0.97, 0.98][r];
          colB[ci * 4] = lo + (1.03 - lo) * rnd(2);
          colB[ci * 4 + 1] = PITCH * 0.58 * (0.96 + rnd(3) * 0.08);
          colB[ci * 4 + 2] = Math.floor(rnd(4) * 6) * (Math.PI / 3) + (rnd(5) - 0.5) * 0.3;
          colB[ci * 4 + 3] = (rnd(6) - 0.5) * 0.025;
          ci++;
        }
      }
    }
  }
  colGeo.setAttribute("aColA", new InstancedBufferAttribute(colA, 4));
  colGeo.setAttribute("aColB", new InstancedBufferAttribute(colB, 4));
  const COL_GLSL = /* glsl */ `
    // How far the wall face stands out from its cliff line: buttresses and recesses at the 5-15 m scale
    float wallProtr(float wz, float side, out float rec) {
      rec = vnoise2(vec2(wz * 0.11, side * 3.0 + 1.0));
      return max(0.0, sin(wz * 0.23 + side * 1.3) * sin(wz * 0.071 + 0.5)) * 1.8 + max(rec - 0.45, 0.0) * 6.0;
    }
  `;
  const colMat = new ShaderMaterial({
    defines: DEFINES,
    uniforms: { ...U, uRock: { value: aaMap } },
    vertexShader: /* glsl */ `
      attribute vec4 aColA;
      attribute vec4 aColB;
      attribute vec4 aIdx;
      varying vec3 vWorldPos;
      varying vec3 vN;
      varying vec3 vTan;
      varying vec4 vCol;
      varying float vU;
      varying vec4 vShw;
      varying float vDrip;
      ${NOISE_GLSL}
      ${COMMON_GLSL}
      ${COL_GLSL}

      vec2 corner(float k, float seed, float r) {
        k = mod(k, 6.0);
        float h = fract(sin(seed * 91.3 + k * 17.17) * 4375.85);
        float h2 = fract(sin(seed * 37.1 + k * 7.31) * 2371.13);
        // Some columns lose a corner and become pentagons
        if (k == floor(fract(seed * 7.7) * 6.0) && fract(seed * 13.1) < 0.35) k += 0.5;
        float a = (k + (h - 0.5) * 0.35) / 6.0 * 6.2832;
        return vec2(cos(a), sin(a)) * r * (0.82 + 0.3 * h2);
      }

      void main() {
        float z = mod(aColA.z + uTravelZ, ${LOOP.toFixed(1)}) - ${(LOOP - 30).toFixed(1)};
        float wz = z - uTravelZ;
        float side = aColA.x;
        float ch = uCliffH * cliffProf(wz, side);
        // Buttresses and recesses at the 5-15 m scale
        float rec;
        float protr = wallProtr(wz, side, rec);
        float x = riverC(wz) + side * (cliffDist(wz, side) + aColA.y - protr * (1.0 - aColA.y * 0.2));
        // Groups of neighbouring columns broken off at similar heights, stepping down toward the front
        float g1 = sin(wz * 0.29 + side * 3.0 + sin(wz * 0.07) * 2.5);
        float g2 = sin(wz * 0.83 + side * 1.7 + g1);
        float brk = clamp(0.5 + 0.6 * g1 + 0.25 * g2, 0.0, 1.0);
        float front = 1.0 - smoothstep(0.0, ${(ROWS * PITCH * 0.87 * 0.75).toFixed(2)}, aColA.y);
        float hn = vnoise2(vec2(wz * 0.4, side)) - 0.5;
        float top = -13.0 + ch * (aColB.x + hn * 0.12) * (1.0 - front * (1.0 - brk) * 0.55);
        float r = aColB.y * (0.8 + 0.4 * fract(aColA.w * 5.3));
        float cy = cos(aColB.z), sy = sin(aColB.z);
        mat2 rot = mat2(cy, sy, -sy, cy);
        float seed = aColA.w;
        bool cap = aIdx.x < 0.0;
        vec2 c = cap ? vec2(0.0) : corner(aIdx.x, seed, r);
        float face = aIdx.y;
        float fi = mod(face, 6.0);
        vec2 e = corner(fi + 1.0, seed, r) - corner(fi, seed, r);
        vec2 on = normalize(vec2(e.y, -e.x) + 1e-5);
        float y = position.y < 1.0 ? -16.0 : (position.y < 2.5 ? top - 0.12 * r : top);
        if (position.y > 2.5) c *= 0.84;
        if (ch < 4.0) y = -30.0;
        vec2 lp = rot * c;
        vec2 tilt = (vec2(fract(seed * 23.7), fract(seed * 41.3)) - 0.5) * 0.35;
        vec3 n = face > 11.5 ? normalize(vec3(tilt.x, 1.0, tilt.y)) : (face > 5.5 ? vec3(on.x * 0.7, 0.71, on.y * 0.7) : vec3(on.x, 0.0, on.y));
        vec2 nr = rot * n.xz;
        vec2 tr = rot * normalize(e + 1e-5);
        vec3 wp = vec3(x + lp.x + aColB.w * (y + 13.0) * side, y, z + lp.y);
        vN = vec3(nr.x, n.y, nr.y);
        vTan = vec3(tr.x, 0.0, tr.y);
        vU = aIdx.z;
        vCol = vec4(seed, top, max(ch, 1.0), 1.0 - rec);
        // Ragged tongues of moss or ash hanging over the lip
        float dn = vnoise2(vec2(wz * 1.3 + seed * 5.0, wp.x * 0.7));
        vDrip = 0.15 + 2.4 * dn * dn * smoothstep(0.25, 0.6, vnoise2(vec2(wz * 0.21, side * 4.0)));
        // Toward the sun at two distances: how deep the ray is inside the wall (x) and the wall's top there (y)
        vec2 ls = normalize(uSunDir.xz + 1e-4);
        float tanL = uSunDir.y / max(length(uSunDir.xz), 0.05);
        for (int k = 1; k <= 2; k++) {
          float sd = float(k * k) * 2.5;
          float z2 = wz + ls.y * sd;
          float rec2;
          float u2 = side * (wp.x + ls.x * sd - riverC(z2)) - cliffDist(z2, side) + wallProtr(z2, side, rec2);
          float h2 = -13.0 + uCliffH * cliffProf(z2, side) * 0.97 - tanL * sd;
          if (k == 1) vShw.xy = vec2(u2, h2); else vShw.zw = vec2(u2, h2);
        }
        vWorldPos = wp;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform sampler2D uRock;
      uniform float uMoss;
      varying vec3 vWorldPos;
      varying vec3 vN;
      varying vec3 vTan;
      varying vec4 vCol;
      varying float vU;
      varying vec4 vShw;
      varying float vDrip;
      ${NOISE_GLSL}
      ${COMMON_GLSL}

      void main() {
        vec3 P = vWorldPos;
        if (P.z < -605.0) discard;
        float vSeed = vCol.x, vTopY = vCol.y, vCh = vCol.z;
        float Z = P.z - uTravelZ;
        vec3 V = normalize(cameraPosition - P);
        float dist = length(P - cameraPosition);
        vec3 bn = normalize(vN);
        float isTop = smoothstep(0.6, 0.9, bn.y);
        float side = P.x > riverC(Z) ? 1.0 : -1.0;
        float rel = (P.y + 13.0) / vCh;
        float below = vTopY - P.y;
        float pw = max(fwidth(P.y), 1e-3);
        // Upper entablature: thin, curving, fanning columns above the regular colonnade
        float ent = smoothstep(0.66, 0.74, rel + (vnoise2(vec2(Z * 0.05, vSeed)) - 0.5) * 0.2) * (1.0 - isTop);
        float fanX = Z * 2.2 + sin(P.y * 0.35 + Z * 0.05) * 1.6 + vnoise2(vec2(Z * 0.3, P.y * 0.08)) * 2.0;
        float fan = 1.0 - smoothstep(0.0, 0.08 + pw * 2.0, abs(fract(fanX) - 0.5) - 0.38);
        vec2 fuv = isTop > 0.5 ? vec2(P.x, Z) : vec2(vU * 0.6 + vSeed * 7.0, P.y * 0.5);
        vec4 t1 = texture2D(uRock, fuv * vec2(0.6, 0.35));
        vec4 t2 = texture2D(uRock, vec2(Z * 0.04, P.y * 0.03) + vSeed * 0.1);
        // Sparse ball-and-socket cross joints: thin dark lines, offset per column
        float jp = P.y * (1.4 + vSeed * 1.6) + vSeed * 9.0;
        float jd = abs(fract(jp) - 0.5) / (1.4 + vSeed * 1.6);
        float joint = (1.0 - smoothstep(0.0, 0.025 + pw, 0.5 / (1.4 + vSeed * 1.6) - jd)) * step(0.65, fract(vSeed * 7.3 + floor(jp) * 0.37));
        joint *= (1.0 - isTop) * (1.0 - smoothstep(35.0, 90.0, dist)) * (1.0 - ent);
        // Rounded vertical edges catch a rim of sky
        float eu = vU * 2.0 - 1.0;
        float rnd = smoothstep(0.7, 1.0, abs(eu)) * sign(eu) * (1.0 - isTop);
        vec3 N = normalize(bn + vTan * rnd * 0.4);
        vec2 tn = (t1.rg * 2.0 - 1.0) * (0.35 + ent * 0.6) + (t2.rg * 2.0 - 1.0) * 0.25;
        N = normalize(N + (isTop > 0.5 ? vec3(tn.x, 0.0, tn.y) : vTan * tn.x + vec3(0.0, tn.y, 0.0)) * 0.5);
        N = normalize(N + vec3(0.0, sign(fract(jp) - 0.5), 0.0) * joint * 0.6);

        float cav = t1.a * 0.6 + t2.a * 0.4;
        // Near-black cool basalt, wet black at the base
        vec3 alb = vec3(0.058, 0.062, 0.069) * (0.8 + 0.3 * vSeed + 0.6 * (cav - 0.5));
        // Each facet of a prism takes its own tone
        float fTone = fract(sin(dot(vTan.xz, vec2(41.3, 17.9)) * 13.7 + vSeed * 91.0) * 437.5);
        alb *= mix(1.0, 0.7 + 0.6 * fTone, 1.0 - isTop);
        alb *= mix(0.55, 1.0, smoothstep(0.0, 0.3, rel));
        float wn = vnoise2(vec2(Z * 0.08, P.y * 0.05 + vSeed));
        alb = mix(alb, vec3(0.075, 0.078, 0.082), smoothstep(0.6, 0.9, wn) * 0.35);
        float streak = smoothstep(0.55, 0.8, vnoise2(vec2(Z * 0.6, P.y * 0.03 + vSeed * 0.2)));
        alb *= 1.0 - streak * 0.4 * (1.0 - isTop);
        alb = mix(alb, vec3(0.07, 0.052, 0.04), smoothstep(0.78, 0.95, vnoise2(vec2(Z * 0.15, P.y * 0.07))) * 0.25);
        float lich = smoothstep(0.74, 0.8, vnoise2(fuv * 1.7 + vSeed * 9.0)) * uStyleW.x * (1.0 - ent);
        alb = mix(alb, vec3(0.16, 0.15, 0.09), lich * 0.4);
        alb *= mix(1.0, 0.8 - 0.35 * fan, ent);
        alb *= 1.0 - joint * 0.6;
        // Tops: moss (Iceland) or ash; the ash also dusts every upward-facing ledge
        float mossTop = isTop * uMoss * uStyleW.x * smoothstep(0.3, 0.55, vnoise2(vec2(P.x, Z) * 0.12));
        alb = mix(alb, vec3(0.1, 0.12, 0.065) * (0.8 + 0.4 * t1.b), mossTop);
        float ashCov = uStyleW.z * max(isTop * (0.35 + 0.45 * smoothstep(0.3, 0.7, vnoise2(vec2(P.x, Z) * 0.5))), smoothstep(0.2, 0.8, N.y) * 0.3);
        // Moss mat (Iceland) or ash spilling over the edge of each column top in ragged tongues
        float dripL = vDrip;
        float drape = (1.0 - smoothstep(dripL * 0.5, dripL, below)) * (1.0 - isTop) * max(uMoss * uStyleW.x, uStyleW.z * 0.8);
        ashCov = max(ashCov, drape * uStyleW.z);
        alb = mix(alb, vec3(0.17, 0.165, 0.16) * (0.8 + 0.3 * t1.b), ashCov);
        alb = mix(alb, mix(vec3(0.07, 0.085, 0.045), vec3(0.15, 0.165, 0.1), smoothstep(0.0, 0.4, below)) * (0.7 + 0.5 * t1.b), drape * uStyleW.x);
        // The mat bulges out over the lip
        N = normalize(N + vec3(0.0, 1.2, 0.0) * drape * (1.0 - smoothstep(0.0, 0.35, below)));

        // Occlusion: faces turned into the wall sit in the grooves between columns, darker deep below the tops
        float slot = smoothstep(0.0, 3.0, below) * (1.0 - isTop);
        float outF = dot(bn.xz, vec2(-side, 0.0));
        float groove = mix(1.0, mix(0.15, 1.0, smoothstep(-0.3, 0.85, outF)), slot);
        float edgeAO = mix(1.0, 0.55, (1.0 - smoothstep(0.0, 0.12, min(vU, 1.0 - vU))) * slot * step(outF, 0.6));
        float recess = mix(1.0, 0.65, smoothstep(0.5, 0.8, vCol.w));
        float ao = groove * edgeAO * recess * mix(0.5, 1.0, smoothstep(0.0, 0.3, rel)) * (0.7 + 0.6 * cav);
        ao = clamp(ao, 0.0, 1.0);
        vec3 L = uSunDir;
        float ndl = max(dot(N, L), 0.0);
        float sunVis = smoothstep(-0.03, 0.03, L.y) * mix(1.0, 0.35, slot * (1.0 - smoothstep(-0.2, 0.9, outF)));
        // Shadows cast along the wall by buttresses that stand further out
        float sh = min(1.0 - smoothstep(-0.3, 0.4, vShw.x) * smoothstep(-0.5, 0.5, vShw.y - P.y),
                       1.0 - smoothstep(-0.3, 0.4, vShw.z) * smoothstep(-0.5, 0.5, vShw.w - P.y));
        sunVis *= mix(1.0, sh, 1.0 - smoothstep(140.0, 200.0, dist));
        vec3 Hh = normalize(L + V);
        float spec = pow(max(dot(N, Hh), 0.0), 24.0) * 0.1 * ndl * sunVis;
        vec3 amb = (uSkyAmb * (0.5 + 0.5 * N.y) + uGroundAmb * (0.5 - 0.5 * N.y)) * ao;
        vec3 lava = lavaLight(P, N) * (uStyleW.x + uStyleW.y * 0.6) * mix(0.2, 0.5, ao);
        vec3 col = alb * (uSunCol * ndl * sunVis * mix(0.6, 1.0, ao) + amb + lava) + uSunCol * spec;

        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - P;
          float pd = length(toP);
          col += alb * uAccent * max(dot(N, toP / pd), 0.0) * 40.0 / (40.0 + pd * pd * 0.05) * uPortalOpen;
        }
        float hAvg = max((cameraPosition.y + P.y) * 0.5 + 13.0, 0.0);
        float fog = 1.0 - exp(-dist * uFogDens * exp(-hAvg * 0.012));
        col = mix(col, atmos(-V), fog);
        col = mix(col, skyBehind(-V, atmos(-V)), farDissolve(P));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const colMesh = new InstancedMesh(colGeo, colMat, colCount);
  colMesh.frustumCulled = false;
  scene.add(colMesh);

  // 4. Steam plumes from the river margins: raymarched boxes in the late pass, stopped at the scene depth
  const PLUMES = 18;
  const plumeGeo = new BoxGeometry(1, 1, 1);
  plumeGeo.translate(0, 0.5, 0);
  const plA = new Float32Array(PLUMES * 4); // base z, x offset (in river half widths), radius, seed
  for (let i = 0; i < PLUMES; i++) {
    const r = (o) => { const v = Math.sin(i * 91.7 + o * 17.3) * 43758.5453; return v - Math.floor(v); };
    plA[i * 4] = (i + r(1) * 0.6) * (LOOP / PLUMES);
    plA[i * 4 + 1] = (r(2) < 0.5 ? -1 : 1) * (0.9 + r(5) * 0.9);
    plA[i * 4 + 2] = 1.5 + r(3) * 3.0;
    plA[i * 4 + 3] = r(4);
  }
  plumeGeo.setAttribute("aPl", new InstancedBufferAttribute(plA, 4));
  const plumeMat = new ShaderMaterial({
    defines: DEFINES,
    uniforms: { ...U, ...depthLayerUniforms, uSteam: { value: 1 }, uSteamH: { value: 55 } },
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: BackSide,
    blending: CustomBlending,
    blendSrc: OneFactor,
    blendDst: OneMinusSrcAlphaFactor,
    blendSrcAlpha: OneFactor,
    blendDstAlpha: OneMinusSrcAlphaFactor,
    vertexShader: /* glsl */ `
      attribute vec4 aPl;
      uniform float uSteamH;
      varying vec3 vWorldPos;
      varying vec4 vPl;
      varying vec3 vBase;
      ${COMMON_GLSL}
      // Per-plume character from its seed: x spread with height, y wind lean, z rise speed, w noise scale.
      // Narrow plumes are jets that rise fast; broad ones billow slowly
      vec4 plumeChar(float s) {
        float a = fract(s * 7.13);
        return vec4(mix(0.12, 0.36, a), mix(0.3, 1.6, fract(s * 13.7)), mix(4.2, 1.3, a) * mix(0.8, 1.2, fract(s * 29.3)),
                    mix(0.09, 0.26, fract(s * 3.71)));
      }
      void main() {
        vec4 ch = plumeChar(aPl.w);
        float z = mod(aPl.x + uTravelZ, ${LOOP.toFixed(1)}) - ${(LOOP - 40).toFixed(1)};
        float wz = z - uTravelZ;
        vec3 base = vec3(riverC(wz) + aPl.y * riverHW(wz), -13.5, z);
        float H = uSteamH * (0.45 + 1.1 * aPl.w);
        float R = aPl.z * 1.8 + H * ch.x * 1.4;
        float lean = H * 0.9 * ch.y;
        vec3 lo = base + vec3(min(0.0, uWind.x * lean) - R, 0.0, min(0.0, uWind.y * lean) - R);
        vec3 hi = base + vec3(max(0.0, uWind.x * lean) + R, H, max(0.0, uWind.y * lean) + R);
        vec3 wp = mix(lo, hi, position + vec3(0.5, 0.0, 0.5));
        vWorldPos = wp;
        vPl = vec4(aPl.z, H, lean, aPl.w);
        vBase = base;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uSteam;
      varying vec3 vWorldPos;
      varying vec4 vPl;
      varying vec3 vBase;
      ${NOISE_GLSL}
      ${COMMON_GLSL}
      ${sceneDistanceGLSL}
      // Per-plume character from its seed: x spread with height, y wind lean, z rise speed, w noise scale.
      // Narrow plumes are jets that rise fast; broad ones billow slowly
      vec4 plumeChar(float s) {
        float a = fract(s * 7.13);
        return vec4(mix(0.12, 0.36, a), mix(0.3, 1.6, fract(s * 13.7)), mix(4.2, 1.3, a) * mix(0.8, 1.2, fract(s * 29.3)),
                    mix(0.09, 0.26, fract(s * 3.71)));
      }

      // Mean of smoothstep(e0, e1, x) as x runs linearly from a to b: filters the threshold over one march step
      float ssG(float u) { u = max(u, 0.0); return u < 1.0 ? u * u * u * (1.0 - 0.5 * u) : u - 0.5; }
      float ssAvg(float e0, float e1, float a, float b) {
        float w = e1 - e0, d = b - a;
        if (abs(d) < 1e-3 * w) return smoothstep(e0, e1, 0.5 * (a + b));
        return w * (ssG((b - e0) / w) - ssG((a - e0) / w)) / d;
      }

      void main() {
        vec3 ro = cameraPosition;
        vec3 rd = normalize(vWorldPos - ro);
        vec4 ch = plumeChar(vPl.w);
        float H = vPl.y;
        float R = vPl.x * 1.8 + H * ch.x * 1.4;
        float lean = vPl.z;
        float dens = mix(0.45, 1.6, fract(vPl.w * 5.31));
        bool puffs = fract(vPl.w * 17.1) < 0.35;
        // A quarter carry sulphur and ash: greyer and a little yellow
        vec3 tint = fract(vPl.w * 11.9) < 0.25 ? vec3(0.78, 0.74, 0.6) : vec3(1.0);
        vec3 lo = vBase + vec3(min(0.0, uWind.x * lean) - R, 0.0, min(0.0, uWind.y * lean) - R);
        vec3 hi = vBase + vec3(max(0.0, uWind.x * lean) + R, H, max(0.0, uWind.y * lean) + R);
        vec3 inv = 1.0 / (rd + vec3(1e-5));
        vec3 ta = (lo - ro) * inv, tb = (hi - ro) * inv;
        vec3 tmn = min(ta, tb), tmx = max(ta, tb);
        float t0 = max(max(max(tmn.x, tmn.y), tmn.z), 0.0);
        float t1 = min(min(tmx.x, tmx.y), tmx.z);
        t1 = min(t1, sceneDistance(rd));
        if (t1 <= t0) discard;
        #ifdef LOW_Q
          const int STEPS = 8;
          const int ENV = 12;
        #else
          const int STEPS = 28;
          const int ENV = 24;
        #endif
        float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + fract(uTime * 60.0) * 0.618034);
        // Cheap pass along the ray: where it comes within reach of the bent plume axis, so the full march spends its steps there
        float de = (t1 - t0) / float(ENV);
        float ea = t1, eb = t0;
        for (int i = 0; i <= ENV * uOne; i++) {
          float t = t0 + float(i) * de;
          vec3 p = ro + rd * t;
          float hl = p.y - vBase.y;
          float hf = clamp(hl / H, 0.0, 1.0);
          float rr = vPl.x * (1.5 + hf * 0.4) + hl * ch.x;
          if (length(p.xz - vBase.xz - uWind * lean * hf * hf) < rr * 1.9 + de && hl < H) { ea = min(ea, t); eb = t; }
        }
        t0 = max(t0, ea - de);
        t1 = min(t1, eb + de);
        if (t1 <= t0) discard;
        float dt = (t1 - t0) / float(STEPS);
        vec3 acc = vec3(0.0);
        float tr = 1.0;
        float nearP = 1.0 - smoothstep(60.0, 140.0, t0);
        float th0 = mix(0.42, 0.45, nearP), th1 = mix(0.62, 0.57, nearP);
        // Shape and threshold inputs at the previous sample; x < -50 marks it unset
        vec2 prv = vec2(-99.0);
        for (int i = 0; i <= STEPS * uOne; i++) {
          float t = t0 + (float(i) - 1.0 + ign) * dt;
          vec3 p = ro + rd * t;
          float hl = p.y - vBase.y;
          float hf = clamp(hl / H, 0.0, 1.0);
          vec2 axis = vBase.xz + uWind * lean * hf * hf;
          // Wide and wispy at the ground, billowing and torn higher up
          float rr = vPl.x * (1.5 + hf * 0.4) + hl * ch.x;
          float radial = length(p.xz - axis) / rr;
          if (radial > 1.9 || hf >= 1.0) { prv = vec2(-99.0); continue; }
          vec3 q = vec3(p.x, p.y - uTime * ch.z, p.z - uTravelZ) * ch.w + vPl.w * 17.0;
          float n = fbm3(q) + (vnoise3(q * 3.3 + uTime * 0.2) - 0.5) * 0.3;
          vec2 cur = vec2(radial + (n - 0.5) * 1.8, n + 0.2 * (1.0 - hf) - 0.12 * (1.0 - smoothstep(0.0, 0.15, hf)));
          vec2 pa = prv.x < -50.0 ? cur : prv;
          prv = cur;
          if (i == 0) continue;
          float den = smoothstep(1.0, 0.2, cur.x) * smoothstep(0.0, 0.03, hf) * (1.0 - smoothstep(0.35, 1.0, hf));
          // Fade out before the box walls so no straight edge shows
          vec2 wallD = min(p.xz - lo.xz, hi.xz - p.xz);
          den *= smoothstep(0.0, 0.25 * R, min(wallD.x, wallD.y));
          // Thins only within a few metres of the eye, so plumes stay until they leave the view
          // Thinning away with the far land, so a plume wrapping round to the far end comes in out of the haze
          den *= ssAvg(th0, th1, pa.y, cur.y) * smoothstep(2.0, 14.0, t) * dens * (1.0 - farDissolve(p));
          // Pulsing vents: separate puffs travelling up the column
          if (puffs) den *= 0.25 + 0.75 * smoothstep(0.25, 0.75, 0.5 + 0.5 * sin(hl * 0.3 - uTime * ch.z * 0.3 + vPl.w * 40.0));
          if (den > 0.002) {
            float a = 1.0 - exp(-den * uSteam * 0.18 * dt);
            float self = exp(-max(1.0 - radial, 0.0) * 1.5);
            vec3 c = uSkyAmb * (0.8 + 0.5 * hf) + uSunCol * max(uSunDir.y, 0.0) * 0.4 * self
              + uLavaRad * 0.8 * exp(-hl * 0.09) * (uStyleW.x + 0.5 * uStyleW.y);
            float f = 1.0 - exp(-t * uFogDens);
            c = mix(c * tint, atmos(rd), f);
            acc += tr * a * c;
            tr *= 1.0 - a;
          }
        }
        gl_FragColor = vec4(acc, 1.0 - tr);
      }
    `,
  });
  const plumeMesh = new InstancedMesh(plumeGeo, plumeMat, PLUMES);
  plumeMesh.frustumCulled = false;
  const lateScene = new Scene();
  lateScene.add(plumeMesh);

  // 5. Ash style: dead, bleached tree snags standing in the tephra, the only thing of a known size
  const SNAGS = lowQ ? 75 : 138;
  const snagGeo = new CylinderGeometry(0.75, 1, 1, 7, 6, true);
  snagGeo.translate(0, 0.5, 0);
  const snA = new Float32Array(SNAGS * 4); // base z, x offset, height, seed
  for (let i = 0; i < SNAGS; i++) {
    const r = (o) => { const v = Math.sin(i * 63.7 + o * 21.9) * 43758.5453; return v - Math.floor(v); };
    // Stands of a dead forest: snags gather in groups along the valley
    const grp = Math.floor(i / 6), gr = (o) => { const v = Math.sin(grp * 41.3 + o * 13.1) * 43758.5453; return v - Math.floor(v); };
    snA[i * 4] = (gr(1) + (r(1) - 0.5) * 0.05) * LOOP;
    const far = gr(2) < 0.35;
    snA[i * 4 + 1] = (gr(3) < 0.5 ? -1 : 1) * Math.max(6, (far ? 90 + gr(4) * 130 : 9 + gr(4) * 22) + (r(4) - 0.5) * 18);
    snA[i * 4 + 2] = 1.5 + r(5) * r(5) * 9;
    snA[i * 4 + 3] = r(6);
  }
  snagGeo.setAttribute("aSn", new InstancedBufferAttribute(snA, 4));
  const snagMat = new ShaderMaterial({
    defines: DEFINES,
    uniforms: { ...U },
    vertexShader: /* glsl */ `
      attribute vec4 aSn;
      varying vec3 vWorldPos;
      varying vec3 vN;
      varying vec3 vSn;
      ${NOISE_GLSL}
      ${COMMON_GLSL}
      ${HEIGHT_GLSL}
      void main() {
        float z = mod(aSn.x + uTravelZ, ${LOOP.toFixed(1)}) - ${(LOOP - 30).toFixed(1)};
        float wz = z - uTravelZ;
        float x = riverC(wz) + aSn.y;
        float lv;
        vec3 zn;
        gDetail = 1.0 - smoothstep(50.0, 220.0, abs(x));
        float gy = terrainH(vec2(x, wz), lv, zn) - 0.4;
        float H = aSn.z;
        float rb = 0.2 + 0.15 * fract(aSn.w * 7.3) + H * 0.02;
        float a = aSn.w * 6.283;
        float lean = (fract(aSn.w * 13.1) - 0.5) * 0.5;
        vec3 p = position;
        float hy = p.y;
        // Taper, a slight bow and a splintered top
        // Snapped off: most tops broken flat with a few splinters standing up
        float spl = fract(sin(dot(p.xz, vec2(12.9, 78.2)) + aSn.w) * 43758.5);
        float r = rb * mix(1.0, 0.7, hy) * (1.0 - 0.35 * smoothstep(0.92, 1.0, hy) * spl);
        vec3 lp = vec3(p.x * r, hy * H * (1.0 - 0.12 * step(0.99, hy) * spl), p.z * r);
        lp.x += lean * hy * H;
        lp.xz = mat2(cos(a), sin(a), -sin(a), cos(a)) * lp.xz;
        vec3 wp = vec3(x, gy, z) + lp;
        vN = normalize(vec3(cos(a) * p.x - sin(a) * p.z, 0.15, sin(a) * p.x + cos(a) * p.z));
        vSn = vec3(hy, aSn.w, H);
        vWorldPos = wp;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      varying vec3 vWorldPos;
      varying vec3 vN;
      varying vec3 vSn;
      ${NOISE_GLSL}
      ${COMMON_GLSL}
      void main() {
        vec3 P = vWorldPos;
        if (P.z < -605.0) discard;
        vec3 V = normalize(cameraPosition - P);
        float dist = length(P - cameraPosition);
        vec3 N = normalize(vN);
        // Silver-grey weathered wood with split grain, ash-stained near the ground
        float ang = atan(N.x, N.z);
        float grain = vnoise2(vec2(ang * 9.0 + vSn.y * 40.0, P.y * 0.6));
        float split = 1.0 - smoothstep(0.0, 0.08, abs(grain - 0.5));
        vec3 alb = vec3(0.2, 0.19, 0.175) * (0.75 + 0.4 * grain) * (1.0 - 0.6 * split * (1.0 - smoothstep(40.0, 90.0, dist)));
        alb = mix(alb, vec3(0.12, 0.115, 0.11), (1.0 - smoothstep(0.0, 0.12, vSn.x)) * 0.7);
        vec3 L = uSunDir;
        float ndl = max(dot(N, L), 0.0);
        float wrap = max(dot(N, L) * 0.6 + 0.4, 0.0);
        vec3 amb = uSkyAmb * (0.6 + 0.4 * N.y) + uGroundAmb * 1.5;
        vec3 col = alb * (uSunCol * mix(ndl, wrap, 0.3) * smoothstep(-0.03, 0.03, L.y) + amb);
        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - P;
          float pd = length(toP);
          col += alb * uAccent * max(dot(N, toP / pd), 0.0) * 40.0 / (40.0 + pd * pd * 0.05) * uPortalOpen;
        }
        float hAvg = max((cameraPosition.y + P.y) * 0.5 + 13.0, 0.0);
        float fog = 1.0 - exp(-dist * uFogDens * exp(-hAvg * 0.012));
        col = mix(col, atmos(-V), fog);
        col = mix(col, skyBehind(-V, atmos(-V)), farDissolve(P));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const snagMesh = new InstancedMesh(snagGeo, snagMat, SNAGS);
  snagMesh.frustumCulled = false;
  scene.add(snagMesh);

  // 6. Embers over the fissure (night only)
  const embers = createStreakField({
    count: 160,
    rMin: 3.5,
    rMax: 26,
    yOffset: -5.0,
    yScale: 0.3,
    baseLength: 0.3,
    baseWidth: 0.06,
    goldRatio: 0.9,
    speedScale: 1.1,
  });
  embers.mesh.renderOrder = 3;
  scene.add(embers.mesh);

  // Per-style lighting and material setups
  const tmpC = new Color();
  // travelZ grows without bound; each visit re-bases it so world coordinates keep float precision
  let travelBase = 0;
  let rebase = true;
  function setCol(u, r, g, b) { u.value.setRGB(r, g, b); }

  return {
    name: "volcanic",
    label: "Volcanic Rift",
    scene,
    lateScene,
    skyMesh: sky,
    applyVariation({ palette, dist }) {
      const r = [];
      for (let i = 0; i < 14; i++) r.push(Math.random());
      rebase = true;
      const style = dist.style ?? Math.floor(r[0] * 3);
      const columns = dist.columns ?? r[1] < 0.45;
      const mood = r[2];
      const sunAz = r[3];
      const cover = r[4];

      U.uAccent.value.copy(palette.accent);
      U.uStyleW.value.set(style === 0 ? 1 : 0, style === 1 ? 1 : 0, style === 2 ? 1 : 0);
      U.uColumns.value = columns ? 1 : 0;
      U.uSeedOff.value.set(r[9] * 4000 - 2000, r[10] * 4000 - 2000);
      U.uHillAmp.value = 0.7 + r[8] * 0.6;
      U.uCliffD.value = 55 + r[13] * 22;
      U.uCliffH.value = 18 + r[12] * 16;
      const fu = floorMat.uniforms;
      fu.uGround.value = style === 0 ? aaMap : style === 1 ? pahMap : ashMap;
      fu.uTile.value = style === 0 ? 4.5 : style === 1 ? 9.0 : 7.0;
      fu.uNStr.value = style === 0 ? 0.9 : style === 1 ? 0.7 : 0.5;
      U.uWind.value.set(r[11] < 0.5 ? -0.55 : 0.55, (r[11] - 0.5) * 0.4);
      skyMat.uniforms.uSunDisc.value = 0;

      if (style === 0) {
        // Iceland: from blue-hour dusk (mood 0) to a dark overcast afternoon (mood 1)
        const day = mood < 0.45 ? mood * 0.5 : 0.35 + (mood - 0.45) * 1.18;
        const el = -0.06 + day * 0.32;
        const az = -0.6 + sunAz * 1.2;
        U.uSunDir.value.set(Math.sin(az), el, -Math.cos(az)).normalize();
        setCol(U.uSunCol, 0.35 * day, 0.36 * day, 0.4 * day);
        setCol(U.uZenith, 0.012 + 0.09 * day, 0.02 + 0.1 * day, 0.05 + 0.11 * day);
        setCol(U.uHorizon, 0.05 + 0.2 * day, 0.055 + 0.2 * day, 0.075 + 0.2 * day);
        setCol(U.uSkyAmb, 0.03 + 0.32 * day, 0.04 + 0.34 * day, 0.07 + 0.36 * day);
        setCol(U.uGroundAmb, 0.004 + 0.02 * day, 0.004 + 0.02 * day, 0.005 + 0.02 * day);
        U.uSunHaze.value = 0.3;
        U.uLavaAmt.value = 1.0;
        U.uLavaSpeed.value = 1.2 + r[6] * 1.6;
        U.uCrust.value = 0.3 + r[6] * 0.35;
        U.uPlate.value = 1.0;
        U.uRiverW.value = 7 + r[7] * 4;
        U.uMoss.value = r[5] < 0.35 ? 0 : 0.4 + r[5] * 0.6;
        U.uSnow.value = r[4] > 0.4 ? 1 : 0;
        U.uFogDens.value = 0.0018 + r[11] * 0.0012;
        setCol(U.uLavaRad, 2.8, 0.7, 0.12);
        U.uShadowAmt.value = 0;
        U.uGlowSky.value.setRGB(0.14, 0.035, 0.008).multiplyScalar(1.0 - day * 0.6);
        skyMat.uniforms.uCloudCover.value = 0.65 + cover * 0.35;
        skyMat.uniforms.uCloudBase.value = 320;
        skyMat.uniforms.uCloudTop.value = 1000;
        setCol(skyMat.uniforms.uCloudDark, 0.02 + 0.12 * day, 0.024 + 0.12 * day, 0.034 + 0.13 * day);
        setCol(skyMat.uniforms.uCloudLit, 0.05 + 0.3 * day, 0.06 + 0.3 * day, 0.08 + 0.32 * day);
        skyMat.uniforms.uCloudGlow.value.setRGB(0.5, 0.14, 0.035).multiplyScalar(1.0 - day * 0.5);
        setCol(U.uMtnCol, 0.012 + 0.03 * day, 0.014 + 0.032 * day, 0.02 + 0.036 * day);
        plumeMat.uniforms.uSteam.value = 1.0;
        plumeMat.uniforms.uSteamH.value = 50;
        plumeMesh.count = PLUMES;
        embers.mesh.visible = day < 0.5;
      } else if (style === 1) {
        // Hawaii: daylight, the sun ahead so the glassy skin glints
        const el = 0.16 + mood * 0.4;
        const az = -0.9 + sunAz * 1.8;
        U.uSunDir.value.set(Math.sin(az), el, -Math.cos(az)).normalize();
        setCol(U.uSunCol, 2.7, 2.5, 2.25);
        setCol(U.uZenith, 0.035, 0.12, 0.42);
        setCol(U.uHorizon, 0.55, 0.63, 0.72);
        setCol(U.uSkyAmb, 0.3, 0.36, 0.46);
        setCol(U.uGroundAmb, 0.05, 0.048, 0.045);
        U.uSunHaze.value = 0.6;
        U.uLavaAmt.value = 1.0;
        U.uLavaSpeed.value = 0.08 + r[6] * 0.1;
        U.uCrust.value = 0.93;
        U.uPlate.value = 1.8;
        U.uRiverW.value = 10 + r[7] * 6;
        U.uBreak.value = 0.62 + r[5] * 0.08;
        U.uMoss.value = 0;
        U.uSnow.value = 0;
        U.uFogDens.value = 0.0003 + r[11] * 0.0004;
        setCol(U.uLavaRad, 1.2, 0.32, 0.06);
        setCol(U.uGlowSky, 0, 0, 0);
        skyMat.uniforms.uCloudCover.value = 0.25 + cover * 0.3;
        skyMat.uniforms.uCloudBase.value = 700;
        skyMat.uniforms.uCloudTop.value = 1500;
        setCol(skyMat.uniforms.uCloudDark, 0.3, 0.33, 0.4);
        setCol(skyMat.uniforms.uCloudLit, 1.0, 0.98, 0.95);
        U.uShadowAmt.value = 0.75;
        U.uShadowCov.value = skyMat.uniforms.uCloudCover.value;
        U.uShadowBase.value = 900;
        setCol(skyMat.uniforms.uCloudGlow, 0, 0, 0);
        setCol(U.uMtnCol, 0.07, 0.075, 0.09);
        plumeMat.uniforms.uSteam.value = 0.35;
        plumeMat.uniforms.uSteamH.value = 35;
        plumeMesh.count = 8;
        embers.mesh.visible = false;
      } else {
        // Ash: dim sun through the plume's canopy, flat brown-grey light
        const el = 0.12 + mood * 0.25;
        const az = -0.5 + sunAz * 1.0;
        U.uSunDir.value.set(Math.sin(az), el, -Math.cos(az)).normalize();
        const s = 0.6 + mood * 0.8;
        setCol(U.uSunCol, 0.9 * s, 0.75 * s, 0.58 * s);
        setCol(U.uZenith, 0.05, 0.046, 0.042);
        setCol(U.uHorizon, 0.36, 0.35, 0.335);
        setCol(U.uSkyAmb, 0.3, 0.3, 0.3);
        setCol(U.uGroundAmb, 0.07, 0.068, 0.066);
        U.uSunHaze.value = 0.9;
        U.uLavaAmt.value = 0.0;
        U.uRiverW.value = 6 + r[7] * 3;
        U.uMoss.value = 0;
        U.uSnow.value = 0;
        U.uFogDens.value = 0.0028 + r[11] * 0.0015;
        setCol(U.uLavaRad, 0, 0, 0);
        setCol(U.uGlowSky, 0, 0, 0);
        skyMat.uniforms.uSunDisc.value = 0.25;
        skyMat.uniforms.uCloudCover.value = 0.9 + cover * 0.1;
        skyMat.uniforms.uCloudBase.value = 260;
        skyMat.uniforms.uCloudTop.value = 1600;
        setCol(skyMat.uniforms.uCloudDark, 0.022, 0.02, 0.018);
        setCol(skyMat.uniforms.uCloudLit, 0.15, 0.135, 0.12);
        U.uShadowAmt.value = 0.5;
        U.uShadowCov.value = 0.55;
        U.uShadowBase.value = 400;
        setCol(skyMat.uniforms.uCloudGlow, 0, 0, 0);
        setCol(U.uMtnCol, 0.13, 0.12, 0.11);
        plumeMesh.count = 0;
        embers.mesh.visible = false;
      }
      plumeMesh.visible = plumeMesh.count > 0;
      colMesh.visible = columns;
      snagMesh.visible = style === 2;
      tmpC.copy(U.uLavaRad.value).multiplyScalar(0.8);
      embers.material.uniforms.uWarmColor.value.copy(tmpC);
      embers.material.uniforms.uCoolColor.value.setRGB(1.8, 0.5, 0.09);
    },
    update(ctx) {
      // The loader swaps in the half-res sky's dome material after creation; share its texture and projection
      const su = sky.material.uniforms;
      if (su && su.uSky && su.uViewProj) {
        U.uSkyTex.value = su.uSky.value;
        U.uSkyVP.value = su.uViewProj.value;
        U.uSkyOn.value = 1;
      }
      if (rebase) {
        travelBase = Math.floor(ctx.travelZ / 4096) * 4096;
        rebase = false;
      }
      const tz = ctx.travelZ - travelBase;
      sky.position.copy(ctx.camPos);
      U.uTime.value = ctx.time;
      U.uTravelZ.value = tz;
      U.uPortalPos.value.copy(ctx.portalPos);
      U.uPortalOpen.value = ctx.portalOpen;

      embers.material.uniforms.uTime.value = ctx.time;
      embers.material.uniforms.uTravelZ.value = tz;
      embers.material.uniforms.uBoost.value = ctx.boost;
      embers.material.uniforms.uPortalPos.value.copy(ctx.portalPos);
      embers.material.uniforms.uPortalOpen.value = ctx.portalOpen;
    },
  };
}
