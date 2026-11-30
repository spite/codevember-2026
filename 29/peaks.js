import {
  Scene,
  Mesh,
  ShaderMaterial,
  SphereGeometry,
  PlaneGeometry,
  Vector3,
  Vector4,
  Matrix4,
  PerspectiveCamera,
  WebGLRenderTarget,
  HalfFloatType,
  Color,
  BackSide,
  DoubleSide,
  DataTexture,
  RGBAFormat,
  RepeatWrapping,
  LinearMipmapLinearFilter,
  LinearFilter,
  RGFormat,
  DataUtils,
} from "three";
import { depthLayerUniforms, sceneDistanceGLSL } from "./depthLayer.js";

const LOW_END =
  typeof navigator !== "undefined" &&
  (/Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent)));

// Styles: light, materials and landforms of each look. Picked per variation (dist.style or seeded random).
const STYLES = [
  {
    name: "alpine summer", baked: true,
    // Midsummer midday: a high sun from the side, so the valley floor and its meadows are in full light
    sunDir: [0.8, 0.15, 0.2], sunY: [0.52, 0.66], sunCol: [3.7, 3.25, 2.65],
    skyZenith: [0.04, 0.15, 0.42], skyHorizon: [0.6, 0.7, 0.84], cloudDark: [0.3, 0.33, 0.4], cloudCover: 0.3,
    rockDark: [0.06, 0.064, 0.07], rockLight: [0.36, 0.365, 0.375], scree: [0.44, 0.44, 0.435],
    grass: [0.07, 0.15, 0.035], grass2: [0.15, 0.19, 0.06], vegLine: 0.6, turfSlope: 0.26,
    snowLine: 0.78, snowCover: 0, snowSlope: 0.46, wet: 0.1, strata: 0, terrace: 0, plateau: 0, rockFine: 1, relief: 1, ice: 0.15,
    joint: 1, macro: 1, ledges: 0.5, treeAmt: 1.0, mist: 0.0, haze: 0.0006, skyAmb: 0.8, bounce: [0.035, 0.035, 0.028], peakHeight: 1.2,
    rangeHeight: 1.0, rangeSnow: 0.0, rangeSnowSlope: 0.42, rangeRock: [0.115, 0.108, 0.1], rangeTerrace: 0,
    floors: [0, 0, 2], waterShallow: [0.035, 0.11, 0.1], waterDeep: [0.008, 0.035, 0.045], frozen: 0, flakes: false,
  },
  {
    name: "high winter", baked: true,
    sunDir: [0.8, 0.1, -0.35], sunY: [0.07, 0.15], sunCol: [2.8, 2.3, 1.9],
    skyZenith: [0.02, 0.075, 0.28], skyHorizon: [0.56, 0.64, 0.78], cloudDark: [0.3, 0.34, 0.44], cloudCover: 0.28,
    rockDark: [0.045, 0.045, 0.05], rockLight: [0.22, 0.22, 0.23], scree: [0.26, 0.26, 0.27],
    grass: [0.1, 0.09, 0.06], grass2: [0.16, 0.14, 0.1], vegLine: 0.2,
    snowLine: 0.0, snowCover: 1, snowSlope: 0.4, wet: 0, strata: 0, terrace: 0, plateau: 0, rockFine: 1, relief: 0.9, ice: 0,
    joint: 0.7, macro: 1, ledges: 0.55, turfSlope: 0.15, cornice: 1, treeAmt: 0.3, mist: 0.35, haze: 0.0012, hazeH: 260, hazeFloor: 0.25, mistStart: 40, mistTail: 14, skyAmb: 0.9, bounce: [0.07, 0.075, 0.08], peakHeight: 1.15,
    rangeHeight: 1.05, rangeSnow: 0.7, rangeSnowSlope: 0.65, rangeRock: [0.08, 0.08, 0.085], rangeTerrace: 0,
    floors: [0, 0, 2], waterShallow: [0.02, 0.07, 0.09], waterDeep: [0.004, 0.02, 0.035], frozen: 0.85, flakes: true,
  },
  {
    name: "arid badlands",
    sunDir: [0.9, 0.24, 0.2], sunY: [0.16, 0.34], sunCol: [3.0, 2.3, 1.6],
    skyZenith: [0.05, 0.15, 0.4], skyHorizon: [0.72, 0.68, 0.64], cloudDark: [0.34, 0.3, 0.32], cloudCover: 0.2,
    rockDark: [0.3, 0.13, 0.065], rockLight: [0.6, 0.42, 0.26], scree: [0.4, 0.28, 0.19],
    grass: [0.5, 0.4, 0.3], grass2: [0.6, 0.52, 0.42], vegLine: 2.0,
    snowLine: 2.0, snowCover: 0, snowSlope: 0.3, wet: 0, strata: 1, terrace: 1, plateau: 1, rockFine: 0.5, relief: 0.65, ice: 0,
    joint: 0, turfSlope: 0.12, treeAmt: 0, mist: 0.0, haze: 0.0009, skyAmb: 0.75, bounce: [0.08, 0.05, 0.035], peakHeight: 1.1,
    rangeHeight: 0.75, rangeSnow: -0.15, rangeSnowSlope: 0.3, rangeRock: [0.36, 0.19, 0.12], rangeTerrace: 1,
    floors: [1, 1, 2], waterShallow: [0.05, 0.08, 0.06], waterDeep: [0.02, 0.03, 0.03], frozen: 0, flakes: false,
  },
  {
    name: "misty himalaya", baked: true,
    sunDir: [-0.85, 0.09, 0.3], sunY: [0.08, 0.17], sunCol: [2.8, 2.3, 1.85],
    skyZenith: [0.018, 0.04, 0.11], skyHorizon: [0.42, 0.47, 0.56], cloudDark: [0.11, 0.12, 0.15], cloudCover: 0.3,
    rockDark: [0.03, 0.029, 0.03], rockLight: [0.19, 0.182, 0.172], scree: [0.25, 0.225, 0.19],
    grass: [0.16, 0.145, 0.12], grass2: [0.25, 0.22, 0.17], vegLine: -0.1,
    snowLine: 0.46, snowCover: 0, snowSlope: 0.38, wet: 0.4, strata: 0, terrace: 0, plateau: 0, rockFine: 1, relief: 1, ice: 1,
    joint: 0.8, macro: 1, ledges: 0.4, turfSlope: 0.15, treeAmt: 0, mist: 0.95, haze: 0.0015, hazeH: 300, hazeFloor: 0.3, mistStart: 40, mistTail: 20, skyAmb: 0.95, bounce: [0.03, 0.03, 0.034], peakHeight: 1.05,
    rangeHeight: 1.4, rangeScale: 0.6, rangeSnow: 0.85, rangeSnowSlope: 0.8, rangeRock: [0.05, 0.05, 0.055], rangeTerrace: 0,
    floors: [0, 1], waterShallow: [0.05, 0.1, 0.1], waterDeep: [0.02, 0.045, 0.05], frozen: 0, flakes: false,
  },
];

// WORLD 6: MOUNTAIN PEAKS
// ---------------------------------------------------------------------------
export function createMountainPeaksWorld(NOISE_GLSL, createStreakField) {
  const scene = new Scene();

  // Uniforms shared by every material of the world (same objects, so one write reaches all)
  const U = {
    uTime: { value: 0 },
    uTravelZ: { value: 0 },
    uPortalPos: { value: new Vector3(0, 0, -290) },
    uPortalOpen: { value: 0 },
    uAccent: { value: new Color(1.45, 0.72, 0.16) },
    uSunDir: { value: new Vector3(0.48, 0.17, -0.86).normalize() },
    uSunCol: { value: new Color(2.65, 1.48, 0.78) },
    uSkyZenith: { value: new Color(0.04, 0.11, 0.28) },
    uSkyHorizon: { value: new Color(0.76, 0.46, 0.32) },
    uCloudDark: { value: new Color(0.16, 0.18, 0.3) },
    uCloudCover: { value: 0.46 },
    uValleyMist: { value: 1.05 },
    // 1 while the marched mist volume draws the valley mist (the surfaces then skip their closed-form version)
    uMistVol: { value: 0 },
    uHaze: { value: 0.002 },
    uHazeH: { value: 90 },
    uHazeFloor: { value: 0.12 },
    uMistStart: { value: 0 },
    uMistTail: { value: 0 },
    uSnowLine: { value: 0.42 },
    // Eroded heightfield baked by tools/erode.mjs (R height 0..1, G water flow), tiling
    uTerrTex: { value: new DataTexture(new Uint16Array([0, 0]), 1, 1, RGFormat, HalfFloatType) },
    // x: on, y: tile size, z: relief, w: tile offset
    uTerr: { value: new Vector4(0, 1400, 130, 0) },
  };
  U.uTerrTex.value.needsUpdate = true;
  const assetsReady = fetch(new URL("./assets/peaks_terrain.bin.gz", import.meta.url))
    .then((r) => new Response(r.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer())
    .then((buf) => {
      const n = Math.round(Math.sqrt(buf.byteLength / 3));
      const h = new Uint16Array(buf, 0, n * n);
      const f = new Uint8Array(buf, n * n * 2, n * n);
      // Height split over R and B (B holds R's half-float rounding error x256), so it keeps ~16 bits and stays filterable
      const data = new Uint16Array(n * n * 4);
      for (let i = 0; i < n * n; i++) {
        const v = h[i] / 65535;
        const hi = DataUtils.toHalfFloat(v);
        data[i * 4] = hi;
        data[i * 4 + 1] = DataUtils.toHalfFloat(f[i] / 255);
        data[i * 4 + 2] = DataUtils.toHalfFloat((v - DataUtils.fromHalfFloat(hi)) * 256);
        data[i * 4 + 3] = DataUtils.toHalfFloat(1);
      }
      const tex = new DataTexture(data, n, n, RGBAFormat, HalfFloatType);
      tex.wrapS = tex.wrapT = RepeatWrapping;
      tex.minFilter = tex.magFilter = LinearFilter;
      tex.needsUpdate = true;
      U.uTerrTex.value = tex;
    })
    .catch(() => {});

  // Sky colour along a view ray without clouds, and aerial perspective of an exponential atmosphere
  const AERIAL_GLSL = /* glsl */ `
    uniform float uHaze;
    uniform float uHazeH;
    uniform float uHazeFloor;
    vec3 hazeColor(vec3 rd) {
      float sunAlign = max(dot(rd, uSunDir), 0.0);
      vec3 c = mix(uSkyHorizon, uSkyZenith, pow(clamp(max(rd.y, 0.0) * 2.0, 0.0, 1.0), 0.56));
      c += mix(uSkyHorizon, uSunCol * 0.45, 0.45 * pow(sunAlign, 2.2)) * exp(-abs(rd.y) * 11.0) * 0.34;
      c += uSunCol * 0.16 * pow(sunAlign, 3.0) * exp(-abs(rd.y) * 5.0) * smoothstep(0.3, 0.08, uSunDir.y);
      return c + uSunCol * 0.12 * pow(sunAlign, 8.0);
    }
    // Density averaged along the ray, scale height uHazeH above the valley floor, plus a height-independent part
    float aerialFog(vec3 p) {
      float d = length(p - cameraPosition);
      float a = max(cameraPosition.y + 12.0, 0.0) / uHazeH;
      float b = max(p.y + 12.0, 0.0) / uHazeH;
      float avg = abs(b - a) > 1e-3 ? (exp(-a) - exp(-b)) / (b - a) : exp(-a);
      return 1.0 - exp(-d * uHaze * (avg + uHazeFloor));
    }
  `;

  // Valley mist: a layer that fills the valley to a drifting top, thins fast above it and is denser low down,
  // integrated in closed form over three stretches of the ray (each with its own bank) instead of marched
  const MIST_GLSL = /* glsl */ `
    uniform float uMistVol;
    uniform float uMistStart;
    uniform float uMistTail;
    // Integral over a stretch of length len of exp(-(y - c) / h), y going linearly from ya to yb
    float mistExpInt(float ya, float yb, float len, float c, float h) {
      float dy = yb - ya;
      if (abs(dy) < 0.02) return len * exp(-((ya + yb) * 0.5 - c) / h);
      return len * h * (exp(-(ya - c) / h) - exp(-(yb - c) / h)) / dy;
    }
    vec4 valleyMist(vec3 ro, vec3 rd, float tHit, float time, float travelZ) {
      float amt = uValleyMist * (1.0 - uMistVol);
      vec4 res = vec4(0.0, 0.0, 0.0, 1.0);
      if (amt < 0.02) return res;
      float topMax = 12.5 * amt;
      float hTop = 1.2 + 2.2 * amt + uMistTail;
      float sunFwd = pow(max(dot(rd, uSunDir), 0.0), 4.0);
      vec3 shadeC = mix(uCloudDark * 0.85, uSkyHorizon * 0.62, 0.5);
      vec3 litC = mix(uSkyHorizon * 0.85, uSunCol * 0.42 + uSkyHorizon * 0.5, 0.3 + 0.6 * sunFwd);
      // The mist starts some way ahead of the camera, so it thickens with distance instead of veiling the foreground
      float t0 = min(uMistStart, tHit);
      for (int i = 0; i < 3; i++) {
        float t1 = max(tHit * (i == 0 ? 0.22 : (i == 1 ? 0.55 : 1.0)), t0);
        float len = t1 - t0;
        float ya = ro.y + rd.y * t0 + 12.0, yb = ro.y + rd.y * t1 + 12.0;
        // The bank is read where most of this stretch's mist is: its low end
        float tm = rd.y < 0.0 ? max(t1 - 14.0 / max(-rd.y, 0.02), (t0 + t1) * 0.5) : min(t0 + 14.0 / max(rd.y, 0.02), (t0 + t1) * 0.5);
        vec3 pm = ro + rd * tm;
        vec2 bq = vec2(pm.x, pm.z - travelZ);
        float bank = vnoise2(bq * 0.0055 + vec2(time * 0.006, 3.1)) * 0.62 + vnoise2(bq * 0.019 + vec2(time * 0.011, 7.7)) * 0.38;
        bank = smoothstep(0.22, 0.72, bank);
        float top = topMax * (0.35 + 0.65 * bank);
        // Denser toward the floor below the top, a short exponential tail above it
        float dens = 0.0;
        float lo = min(ya, yb), hi = max(ya, yb);
        float fBelow = hi <= top ? 1.0 : (lo >= top ? 0.0 : (top - lo) / (hi - lo));
        float kTop = exp(-top / 26.0);
        if (fBelow > 0.0) {
          float yEnd = hi <= top ? hi : top;
          dens += mistExpInt(lo, yEnd, len * fBelow, 0.0, 26.0);
        }
        if (fBelow < 1.0) {
          float yStart = lo >= top ? lo : top;
          dens += kTop * mistExpInt(yStart, hi, len * (1.0 - fBelow), top, hTop);
        }
        float tau = dens * 0.01 * amt * (0.3 + 0.7 * bank) * (i == 0 ? smoothstep(2.0, 30.0, t1) : 1.0);
        float a = 1.0 - exp(-tau);
        // Lit toward the top of the layer, in its own shade lower down
        float lit = clamp((pm.y + 12.0) / max(top, 1.0), 0.0, 1.0);
        res.rgb += res.a * a * mix(shadeC, litC, 0.2 + 0.7 * lit);
        res.a *= 1.0 - a;
        t0 = t1;
      }
      return res;
    }
  `;

  // Noise LUT reads at lod 0 (it has no mips): no implicit derivatives, so FXC need not unroll the loops around them
  const LOD_NOISE_GLSL = /* glsl */ `
    float vnoise3L(vec3 p) {
      vec3 i = floor(p);
      vec3 f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      vec2 rg = textureLod(uNoiseLUT, ((i.xy + vec2(37.0, 17.0) * i.z) + f.xy + 0.5) / 256.0, 0.0).rg;
      return mix(rg.r, rg.g, f.z);
    }
    float fbm3L(vec3 p) {
      float v = 0.0;
      float a = 0.5;
      for (int i = 0; i < 4; i++) {
        v += a * vnoise3L(p);
        p = p * 2.02 + vec3(13.7, 29.1, 7.3);
        a *= 0.5;
      }
      return v;
    }
    #define vnoise3 vnoise3L
    #define fbm3 fbm3L
    // vnoise2 with its analytic gradient (yz): one call site instead of a finite-difference pair
    vec3 vnoise2d(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      vec2 du = 6.0 * f * (1.0 - f);
      float a = hash12(i), b = hash12(i + vec2(1.0, 0.0)), c = hash12(i + vec2(0.0, 1.0)), d = hash12(i + vec2(1.0, 1.0));
      float k = a - b - c + d;
      return vec3(a + (b - a) * u.x + (c - a) * u.y + k * u.x * u.y, du * vec2(b - a + k * u.y, c - a + k * u.x));
    }
    // Crease 1 - |2n - 1| of a noise and its slope
    vec2 creaseD(vec3 n, float axis) {
      return vec2(1.0 - abs(n.x * 2.0 - 1.0), -2.0 * sign(n.x * 2.0 - 1.0) * (axis < 0.5 ? n.y : n.z));
    }
    // smoothstep and its slope
    vec2 smoothstepD(float e0, float e1, vec2 x) {
      float t = clamp((x.x - e0) / (e1 - e0), 0.0, 1.0);
      return vec2(t * t * (3.0 - 2.0 * t), 6.0 * t * (1.0 - t) / (e1 - e0) * x.y);
    }
  `;

  // 1. Sky with curved planetary cumulus and the sun
  const skyGeo = new SphereGeometry(650, 48, 32);
  const skyMat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: { ...U, uStarVis: { value: 0.0 }, uSkyLite: { value: 0.0 } },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        vec4 clip = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position = clip.xyww;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uSunDir;
      uniform vec3 uSunCol;
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform vec3 uCloudDark;
      uniform float uCloudCover;
      uniform float uStarVis;
      uniform float uSkyLite;
      varying vec3 vDir;
      ${NOISE_GLSL}

      float hgPhase(float c, float g) {
        float g2 = g * g;
        return (1.0 - g2) / max(4.0 * 3.1415926 * pow(1.0 + g2 - 2.0 * g * c, 1.5), 0.001);
      }

      float sampleAlpineCloud(vec3 p, float hFrac, float cover, float t, float travelZ, bool hiDetail) {
        if (hFrac <= 0.0 || hFrac >= 1.0) return 0.0;
        vec2 drift = vec2(t * 14.0, -travelZ * 10.0);
        vec2 q = (p.xz + drift) * 0.00088;
        float macro = fbm2(q * 0.60 + vec2(3.1, -1.9));
        float body3 = fbm3(vec3(q * 1.50, hFrac * 1.65 + 0.25));
        float raw = smoothstep(0.28, 0.74, mix(macro, body3, 0.48));
        float cov = smoothstep(1.0 - cover * 1.05, 1.0 - cover * 1.05 + 0.34, raw);
        if (cov <= 0.001) return 0.0;
        float topH = 0.28 + 0.72 * cov;
        float hProf = smoothstep(0.0, 0.13, hFrac) * smoothstep(topH, topH * 0.38, hFrac);
        float d = cov * hProf;
        if (d <= 0.001) return 0.0;
        if (hiDetail) {
          float p1 = fbm3(vec3(q * 3.6 + vec2(0.0, t * 0.022), hFrac * 4.0));
          float p2 = 1.0 - abs(vnoise3(vec3(q * 7.8 - vec2(t * 0.028, 0.0), hFrac * 7.5)) * 2.0 - 1.0);
          float erode = ((1.0 - p1) * 0.65 + p2 * 0.35) * (0.48 + 0.24 * hFrac);
          d = clamp((d - erode * (1.0 - d * 0.48)) * 2.2, 0.0, 1.0);
        } else {
          d = clamp(d * 1.4, 0.0, 1.0);
        }
        return d;
      }

      void main() {
        vec3 d = normalize(vDir);
        float elev = max(d.y, 0.0);
        vec3 col = mix(uSkyHorizon, uSkyZenith, pow(clamp(elev * 2.0, 0.0, 1.0), 0.56));

        float sunAlign = max(dot(d, uSunDir), 0.0);
        float horizBand = exp(-abs(d.y) * 11.0);
        col += mix(uSkyHorizon, uSunCol * 0.45, 0.45 * pow(sunAlign, 2.2)) * horizBand * 0.34;
        // Low sun: a broad warm glow along the horizon on its side of the sky
        col += uSunCol * 0.16 * pow(sunAlign, 3.0) * exp(-abs(d.y) * 5.0) * smoothstep(0.3, 0.08, uSunDir.y);
        col += uSunCol * (0.12 * pow(sunAlign, 8.0) + 0.52 * pow(sunAlign, 64.0));
        col += uSunCol * smoothstep(0.9986, 0.9996, sunAlign) * 3.8;

        if (uStarVis > 0.01 && d.y > 0.02) {
          float st = starLayer(d, 155.0, 0.932, uTime);
          col += mix(vec3(0.82, 0.92, 1.0), vec3(1.0, 0.92, 0.80), hash13(floor(d * 155.0))) * st * 2.8 * smoothstep(0.02, 0.25, d.y) * uStarVis;
        }

        if (d.y > -0.01 && uCloudCover > 0.02) {
          float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          const float PLANET_R = 14000.0;
          float h0 = 190.0;
          float h1 = 600.0;
          float b = PLANET_R * d.y;
          float t0 = -b + sqrt(max(b * b + 2.0 * PLANET_R * h0 + h0 * h0, 0.0));
          float t1 = min(-b + sqrt(max(b * b + 2.0 * PLANET_R * h1 + h1 * h1, 0.0)), 4800.0);
          if (t1 > t0 + 1.0) {
            const int STEPS = 16;
            int nSteps = uSkyLite > 0.5 ? 8 : STEPS;
            float dt = (t1 - t0) / float(nSteps);
            float phase = mix(hgPhase(dot(d, uSunDir), -0.25), hgPhase(dot(d, uSunDir), 0.72), 0.68) * 3.8 + 0.36;
            vec3 accum = vec3(0.0);
            float trans = 1.0;
            for (int i = 0; i < STEPS; i++) {
              if (i >= nSteps || trans < 0.03) break;
              float t = t0 + (float(i) + ign) * dt;
              vec3 p = d * t;
              float alt = length(p + vec3(0.0, PLANET_R, 0.0)) - PLANET_R;
              float hFrac = clamp((alt - h0) / (h1 - h0), 0.0, 1.0);
              float dens = sampleAlpineCloud(p, hFrac, uCloudCover, uTime, uTravelZ, true);
              if (dens > 0.004) {
                float stepA = 1.0 - exp(-dens * 0.022 * dt);
                float sunOpt = 0.0;
                if (dens > 0.015) {
                  for (int s = 1; s <= 2; s++) {
                    vec3 sp = p + uSunDir * (float(s) * float(s) * 42.0);
                    float sAlt = length(sp + vec3(0.0, PLANET_R, 0.0)) - PLANET_R;
                    float sH = clamp((sAlt - h0) / (h1 - h0), 0.0, 1.0);
                    if (sH < 1.0) sunOpt += sampleAlpineCloud(sp, sH, uCloudCover, uTime, uTravelZ, false) * (float(s) * 44.0);
                  }
                }
                sunOpt *= 0.026;
                float ms = exp(-sunOpt) * (1.0 - 0.68 * exp(-sunOpt * 2.2)) + 0.24 * exp(-sunOpt * 0.28);
                vec3 amb = mix(uCloudDark * 0.85, uSkyHorizon * 0.62 + uSkyZenith * 0.55, 0.14 + 0.86 * pow(hFrac, 0.85));
                vec3 sampleCol = mix(amb + uSunCol * ms * phase * 0.68, uSkyHorizon, (1.0 - exp(-t * 0.00018)) * 0.58);
                accum += trans * stepA * sampleCol;
                trans *= (1.0 - stepA);
              }
            }
            col = mix(col, accum + col * trans, smoothstep(-0.005, 0.035, d.y));
          }
        }

        if (uPortalOpen > 0.005) {
          float pAlign = max(dot(d, normalize(uPortalPos)), 0.0);
          col += uAccent * 0.65 * pow(pAlign, 10.0) * uPortalOpen;
          col += (uAccent + vec3(0.55)) * pow(pAlign, 85.0) * 1.4 * uPortalOpen;
        }
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const sky = new Mesh(skyGeo, skyMat);
  sky.renderOrder = 5;
  scene.add(sky);

  // 2. Valley terrain: a coarse world-locked heightfield mesh plus a fine near mesh around the camera
  // Path / river / holloway footprint along the winding valley centre; also evaluated per fragment for crisp edges
  const CORRIDOR_GLSL = /* glsl */ `
    // Sedimentary beds in "bed height": height above the floor shifted so beds thicken and thin (6-8 m on average,
    // 3.5-10.5 m each) and undulate gently across the land, instead of all lying exactly 7 m apart
    float bedWarp(float h, vec2 wuv) {
      return h + 7.0 * (vnoise2(vec2(h * 0.032, 1.3)) - 0.5) + 6.0 * (vnoise2(wuv * 0.0035 + 4.2) - 0.5);
    }
    float corridorCenter(float wz) { return sin(wz * 0.015) * 11.5 + cos(wz * 0.032 + 1.2) * 4.2; }
    float riverHalfW(vec2 wuv, float riverAmt) { return (6.2 + vnoise2(wuv * 0.022) * 7.2) * max(riverAmt, 0.65); }
    // 0 at the water's edge, 1 where the gravel beach meets the valley floor (its width wanders between 4 and 18 m)
    float beachRamp(vec2 wuv, float dx, float riverW) {
      float shelf = vnoise2(vec2(wuv.x * 0.04, wuv.y * 0.031) + 4.1);
      return smoothstep(riverW * 1.15, riverW * 1.15 + 4.0 + 14.0 * shelf * shelf, dx);
    }
    // Depth of the carved river bed: it shelves gently on the beach side, its edge wanders, gravel mounds on the bank
    float riverCarve(vec2 wuv, float dx, float rw) {
      float side = sign(wuv.x - corridorCenter(wuv.y));
      float beachSide = smoothstep(0.3, 0.65, vnoise2(vec2(wuv.y * 0.011, side * 3.7)));
      float dxW = dx + (vnoise2(vec2(wuv.y * 0.035, side * 5.1)) - 0.5) * rw * 0.7;
      float cm = mix(1.0 - smoothstep(rw * 0.72, rw * 1.48, dxW), 1.0 - smoothstep(rw * 0.35, rw * 1.7, dxW), beachSide * 0.85);
      float mound = (vnoise2(wuv * vec2(0.09, 0.04) + 1.3) - 0.5) * 1.2 * smoothstep(0.1, 0.5, cm) * (1.0 - smoothstep(0.7, 0.95, cm));
      return pow(smoothstep(0.0, 0.9, cm), 1.6) * 2.8 - mound;
    }
    float corridorMask(vec2 wuv, float canyonWidth, float riverAmt, float floorMode) {
      float dx = abs(wuv.x - corridorCenter(wuv.y)) / max(canyonWidth, 0.5);
      float riverW = riverHalfW(wuv, riverAmt);
      if (floorMode < 1.5) {
        return riverAmt > 0.05 ? (1.0 - smoothstep(riverW * 0.72, riverW * 1.48, dx)) : 0.0;
      } else if (floorMode < 2.5) {
        float wRaw = clamp(vnoise2(vec2(wuv.y * 0.022, wuv.x * 0.015) + vec2(2.3, 7.1)), 0.0, 1.0);
        float pathW = (1.5 + wRaw * sqrt(wRaw) * 3.8) * max(riverAmt, 0.65);
        return 1.0 - smoothstep(pathW * 0.55, pathW * 1.35, dx);
      }
      float hwErode = (vnoise2(vec2(wuv.x * 0.055, wuv.y * 0.042)) - 0.5) * 3.8;
      float hwW = 6.2 + vnoise2(wuv * 0.026) * 2.8;
      return 1.0 - smoothstep(hwW * 0.35, hwW * 1.45, max(dx + hwErode, 0.0));
    }
  `;
  // Near-detail region: a fine, world-locked mesh replaces the coarse terrain inside this box around the camera.
  // Toward its edge it morphs onto the coarse mesh's own triangles, so the two meet exactly (no crack, no pop).
  const NEAR_GLSL = /* glsl */ `
    const float NEAR_HALF_W = 57.0;
    const float NEAR_Z_MIN = -108.0;
    const float NEAR_Z_MAX = 18.0;
    float nearInside(vec2 xz) {
      return min(NEAR_HALF_W - abs(xz.x - cameraPosition.x), min(xz.y - NEAR_Z_MIN, NEAR_Z_MAX - xz.y));
    }
  `;
  const MOUNTAIN_HEIGHT_GLSL = /* glsl */ `
    ${CORRIDOR_GLSL}
    uniform float uTerrace;
    uniform float uPlateau;
    uniform float uRockFine;
    uniform sampler2D uTerrTex;
    uniform vec4 uTerr;
    // Baked eroded relief (0..1) and water flow at a valley point
    vec2 bakedTerr(vec2 wuv) {
      vec4 t = textureLod(uTerrTex, wuv / uTerr.y + vec2(uTerr.w, uTerr.w * 0.618), 0.0);
      return vec2(t.r + t.b / 256.0, t.g);
    }
    // Cubic B-spline filtered (4 bilinear taps): smooth slopes for the fine near mesh instead of texel facets
    vec2 bakedTerrB(vec2 wuv) {
      vec2 sz = vec2(textureSize(uTerrTex, 0));
      vec2 p = (wuv / uTerr.y + vec2(uTerr.w, uTerr.w * 0.618)) * sz - 0.5;
      vec2 i = floor(p), f = p - i;
      vec2 w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0, w1 = (4.0 - 6.0 * f * f + 3.0 * f * f * f) / 6.0;
      vec2 w3 = f * f * f / 6.0, w2 = 1.0 - w0 - w1 - w3;
      vec2 s0 = w0 + w1, s1 = w2 + w3;
      vec2 c0 = (i - 0.5 + w1 / s0) / sz, c1 = (i + 1.5 + w3 / s1) / sz;
      vec4 t = (textureLod(uTerrTex, c0, 0.0) * s0.x + textureLod(uTerrTex, vec2(c1.x, c0.y), 0.0) * s1.x) * s0.y
             + (textureLod(uTerrTex, vec2(c0.x, c1.y), 0.0) * s0.x + textureLod(uTerrTex, c1, 0.0) * s1.x) * s1.y;
      return vec2(t.r + t.b / 256.0, t.g);
    }
    float ridgedMtn(vec2 p) {
      float v = 0.0;
      float a = 0.54;
      float weight = 1.0;
      mat2 r = mat2(0.80, -0.60, 0.60, 0.80);
      for (int i = 0; i < 3; i++) {
        // Crease rounded over a few metres, so crests don't saw-tooth along the coarse grid
        float c = vnoise2(p) * 2.0 - 1.0;
        float n = 1.0 - sqrt(c * c + 0.012) + 0.1095;
        n = n * n * weight;
        weight = clamp(n * 1.65, 0.15, 1.0);
        v += n * a;
        p = r * p * 2.06 + vec2(9.1, 17.3);
        a *= 0.48;
      }
      return v;
    }

    float ridgedMtn2(vec2 p) {
      float n0 = 1.0 - abs(vnoise2(p) * 2.0 - 1.0);
      p = mat2(0.80, -0.60, 0.60, 0.80) * p * 2.08 + vec2(7.3, 13.1);
      float n1 = 1.0 - abs(vnoise2(p) * 2.0 - 1.0);
      return n0 * n0 * 0.64 + n1 * n1 * 0.34;
    }

    float sminH(float a, float b, float k) {
      float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
      return mix(b, a, h) - k * h * (1.0 - h);
    }

    // fine = 1 adds the metre-scale rock structure only the near mesh can hold
    float evalPeakHeight(vec2 wuv, float peakHeight, float canyonWidth, float riverAmt, float floorMode, float fine) {
      float riverCenter = corridorCenter(wuv.y);
      float dx = abs(wuv.x - riverCenter) / max(canyonWidth, 0.5);
      float riverMask = corridorMask(wuv, canyonWidth, riverAmt, floorMode);

      // Interlocking spurs and side gullies (smooth cross-valley phase shift, no x = 0 seam)
      float sideCut = smoothstep(0.28, 0.76, vnoise2(vec2(wuv.x * 0.015, wuv.y * 0.026 + mix(1.3, 5.1, smoothstep(-18.0, 18.0, wuv.x)))));
      float canyonMask = smoothstep(9.5, 56.0, dx) * (0.48 + 0.68 * sideCut);
      float outerRange = smoothstep(38.0, 140.0, dx);
      float safeCorridor = smoothstep(11.0, 26.0, abs(wuv.x));

      float mtn = 0.0;
      bool baked = uTerr.x > 0.5;
      if (baked || canyonMask > 0.001 || outerRange > 0.001) {
        vec2 warp = (vec2(vnoise2(wuv * 0.010 + vec2(3.1, 1.7)), vnoise2(wuv * 0.010 + vec2(7.4, 5.2))) - 0.5) * 56.0;
        if (baked) {
          // Wide trough: a flat floor to the slope foot, then eroded slopes up to a crest 150-380 m out; each side wanders
          float dxM = abs(wuv.x - riverCenter);
          float side = sign(wuv.x - riverCenter);
          float nF = vnoise2(vec2(wuv.y * 0.0042, side * 2.3 + 0.7));
          float nR = vnoise2(vec2(wuv.y * 0.0027, side * 4.1 + 5.2));
          float nH = vnoise2(vec2(wuv.y * 0.0031, side * 6.7 + 1.9));
          float rB = (fine > 0.0 ? bakedTerrB(wuv) : bakedTerr(wuv)).r;
          float foot = (42.0 + 30.0 * nF) * clamp(canyonWidth, 1.0, 1.25);
          float ridge = 150.0 + 230.0 * nR;
          // High ground in the bake pushes spurs toward the river, never closer than 30 m
          float e = clamp((dxM + clamp((rB - 0.28) * 60.0, -30.0, 12.0) - foot) / (ridge - foot), 0.0, 1.0);
          // Gentle toe, steep mid-slope; falls away behind the crest so the crest is the skyline, not the tile edge
          float P = mix(e, e * e * (3.0 - 2.0 * e), 0.6) * (1.0 - 0.5 * smoothstep(ridge, max(ridge + 60.0, 455.0), dxM));
          mtn = P * (110.0 + 70.0 * nH) * peakHeight * (0.65 + 0.6 * min(rB / 0.55, 1.3)) * (0.18 + 0.82 * safeCorridor);
          // The floor isn't flat: it rises toward the slope foot and rolls in moraine hummocks, clear of the corridor
          float hum = vnoise2(wuv * 0.016 + 2.3) * 0.6 + vnoise2(wuv * 0.047 + 6.1) * 0.4 - 0.32;
          mtn += (pow(smoothstep(12.0, foot + 20.0, dxM), 1.5) * (7.0 + 9.0 * rB) + hum * 8.0 * smoothstep(10.0, 34.0, dxM)) * peakHeight;
        } else {
          float primary = ridgedMtn((wuv + warp) * 0.012);
          float secondary = ridgedMtn2(wuv * 0.028 + vec2(12.3, -4.7)) * 0.38;
          // A slow tilt across each massif: summits lean, with one steep face and one long shoulder
          float skew = 0.5 + vnoise2(wuv * 0.017 + vec2(2.7, 8.3));
          mtn = (primary * 68.0 * skew + secondary * 26.0) * peakHeight * (canyonMask * 0.85 + outerRange * 0.52) * (0.18 + 0.82 * safeCorridor);
        }

        float wall = smoothstep(2.0, 24.0, mtn);
        if (wall > 0.0) {
          // Gullies incised down the walls (they fall along x), a few metres apart along the valley
          float gN = vnoise2(vec2(wuv.x * 0.035, wuv.y * 0.07) + warp * 0.04);
          float g = 1.0 - abs(gN * 2.0 - 1.0);
          float gDepth = 0.35 + 1.3 * vnoise2(wuv * 0.021 + 9.0);
          if (!baked) mtn -= g * g * g * 6.0 * wall * peakHeight * gDepth;
          if (uPlateau > 0.0) {
            // Mesa caps: the walls end on flat tablelands at a few levels
            float cap = (24.0 + 26.0 * vnoise2(wuv * 0.006 + 5.3)) * peakHeight;
            mtn = mix(mtn, sminH(mtn, cap + (mtn - cap) * 0.05, 5.0), uPlateau);
          }
          if (fine > 0.0) {
            // Jointed blocks and buttresses at metre scale
            float b = vnoise2(vec2(wuv.x * 0.22, wuv.y * 0.35) + 11.0);
            float j = 1.0 - abs(vnoise2(vec2(wuv.x * 0.12, wuv.y * 0.5) + gN * 2.0) * 2.0 - 1.0);
            float g2 = 1.0 - abs(vnoise2(vec2(wuv.x * 0.07, wuv.y * 0.2) + gN * 1.5) * 2.0 - 1.0);
            mtn += ((b - 0.5) * 1.5 - j * j * j * 1.3 - g2 * g2 * g2 * 2.2 * gDepth) * wall * fine * uRockFine;
          }
        }
      }

      // Valley floor gravel bars and moraine undulations
      float bumpDamp = floorMode < 0.5 ? 0.92 : (floorMode < 1.5 ? 0.28 : (floorMode < 2.5 ? 0.0 : 0.22));
      float floorBump = (vnoise2(wuv * 0.038) * 0.68 + vnoise2(wuv * 0.082) * 0.32) * 3.4 * (1.0 - riverMask * bumpDamp);
      // River banks: a gravel beach at water level on one side, a turf cut bank on the other, swapping along the river
      float carve = pow(smoothstep(0.0, 0.9, riverMask), 1.6) * 2.8;
      float rw = riverHalfW(wuv, riverAmt);
      if (floorMode < 0.5 && riverAmt > 0.05 && dx < rw * 1.15 + 18.0) {
        float beachSide = smoothstep(0.3, 0.65, vnoise2(vec2(wuv.y * 0.011, sign(wuv.x - riverCenter) * 3.7)));
        floorBump *= mix(beachRamp(wuv, dx, rw), 1.0, (1.0 - beachSide) * smoothstep(rw * 0.6, rw * 1.1, dx));
        carve = riverCarve(wuv, dx, rw);
      }
      float y = -11.8 + (mtn + floorBump);

      if (uTerrace > 0.0) {
        // Sedimentary steps every 7 m: soft slope, then a caprock cliff, then a flat bench
        float hB = bedWarp(y + 11.8, wuv);
        float u = hB / 7.0;
        float fl = floor(u);
        float fr = u - fl;
        float g = 0.4 * min(fr / 0.6, 1.0) + 0.6 * smoothstep(0.6, 0.8, fr);
        // Stepped in bed height, then shifted back by the same offset
        y = mix(y, y + (fl + g) * 7.0 - hB, uTerrace * smoothstep(6.0, 18.0, mtn));
      }

      if (floorMode < 0.5) {
        // River: carved bed and braided gravel islands
        y -= carve;
        if (riverMask > 0.25) {
          vec2 islP = vec2((wuv.x - riverCenter) * 0.045, wuv.y * 0.02) + vec2(4.7, 9.2);
          float islNoise = vnoise2(islP) * 0.8 + vnoise2(islP * 3.3) * 0.2;
          float islS = smoothstep(0.45, 0.95, islNoise);
          float island = islS * smoothstep(0.28, 0.78, riverMask);
          y += island * 3.1;
        }
      } else if (floorMode < 1.5) {
        // Dry wash: cobble bars and flood channels
        float cobbleMounds = (vnoise2(vec2((wuv.x - riverCenter) * 0.14, wuv.y * 0.065)) - 0.5) * 1.65;
        float subChannel = smoothstep(0.55, 0.95, riverMask) * (0.5 + 0.5 * sin(wuv.y * 0.05 + vnoise2(wuv * 0.04) * 4.0));
        y -= smoothstep(0.0, 0.85, riverMask) * 2.2;
        y += (cobbleMounds - subChannel * 0.75) * smoothstep(0.15, 0.80, riverMask);
      } else if (floorMode < 2.5) {
        // Path: shallow worn trail
        float trailRough = (vnoise2(wuv * 0.14) - 0.5) * 0.3;
        y += (trailRough - 0.14) * smoothstep(0.0, 1.0, riverMask);
      } else {
        // Holloway: rounded sunken U-trough with ruts
        float hwErode = (vnoise2(vec2(wuv.x * 0.055, wuv.y * 0.042)) - 0.5) * 3.8;
        float hwW = 7.4 + vnoise2(wuv * 0.026) * 2.8;
        float uT = clamp(max(dx + hwErode, 0.0) / hwW, 0.0, 1.0);
        float uBase = clamp(0.5 + 0.5 * cos(uT * 3.14159265), 0.0, 1.0);
        float uProfile = uBase * sqrt(uBase);
        float slump = (vnoise2(wuv * 0.095) - 0.5) * 1.45 * sin(uT * 3.14159265);
        float bedUneven = (vnoise2(wuv * 0.13) - 0.5) * 1.15 * uProfile;
        float sArg = (dx - 11.5) / 7.5;
        float shoulder = exp(-(sArg * sArg)) * (1.0 - uProfile * 0.85);
        y += shoulder * 1.25 + slump + bedUneven;
        y -= uProfile * 4.1;
      }

      return y;
    }
  `;

  // Seamless tileable rock normal map + detail map (R cavity, G crevice AO, B grit, A height), mipmapped
  function createRockDetailMaps(size = 256) {
    const hBuf = new Float32Array(size * size);
    function phash(ix, iy, period, seed) {
      const x = ((ix % period) + period) % period;
      const y = ((iy % period) + period) % period;
      const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
      return n - Math.floor(n);
    }
    function tileNoise(u, v, period, seed) {
      const fx = u * period, fy = v * period;
      const ix = Math.floor(fx), iy = Math.floor(fy);
      const tx = fx - ix, ty = fy - iy;
      const ux = tx * tx * (3 - 2 * tx), uy = ty * ty * (3 - 2 * ty);
      const a = phash(ix, iy, period, seed), b = phash(ix + 1, iy, period, seed);
      const c = phash(ix, iy + 1, period, seed), d = phash(ix + 1, iy + 1, period, seed);
      return (a + (b - a) * ux) + ((c + (d - c) * ux) - (a + (b - a) * ux)) * uy;
    }
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++) {
        const u = x / size;
        const r1 = 1.0 - Math.abs(tileNoise(u, v, 5, 1.3) * 2 - 1);
        const r2 = 1.0 - Math.abs(tileNoise(u + 0.37, v + 0.19, 10, 3.7) * 2 - 1);
        const r3 = 1.0 - Math.abs(tileNoise(u * 0.8 + v * 0.6, v * 0.8 - u * 0.6, 18, 7.1) * 2 - 1);
        const r4 = tileNoise(u, v, 36, 11.9);
        const r5 = tileNoise(u, v, 84, 17.3);
        const crack = Math.min(r1, r2 * 0.85 + r3 * 0.15);
        const crag = (r1 * r1 * 0.38 + r2 * r2 * 0.28 + r3 * r3 * 0.18 + r4 * 0.10 + r5 * 0.06);
        const h = crag - Math.max(0, 0.22 - crack) * 1.45;
        hBuf[y * size + x] = h;
      }
    }
    const normData = new Uint8Array(size * size * 4);
    const detData = new Uint8Array(size * size * 4);
    const strength = 5.4;
    for (let y = 0; y < size; y++) {
      const ym = (y - 1 + size) % size, yp = (y + 1) % size;
      for (let x = 0; x < size; x++) {
        const xm = (x - 1 + size) % size, xp = (x + 1) % size;
        const hL = hBuf[y * size + xm], hR = hBuf[y * size + xp];
        const hD = hBuf[ym * size + x], hU = hBuf[yp * size + x];
        const hC = hBuf[y * size + x];
        const dx = (hL - hR) * strength;
        const dy = (hD - hU) * strength;
        const invL = 1.0 / Math.hypot(dx, dy, 1.0);
        const i4 = (y * size + x) * 4;
        normData[i4]     = Math.round((dx * invL * 0.5 + 0.5) * 255);
        normData[i4 + 1] = Math.round((dy * invL * 0.5 + 0.5) * 255);
        normData[i4 + 2] = Math.round((invL * 0.5 + 0.5) * 255);
        normData[i4 + 3] = 255;
        const avgN = 0.25 * (hL + hR + hD + hU);
        const cav = Math.max(0, Math.min(1, 0.55 + (hC - avgN) * 6.5));
        const ao = Math.max(0, Math.min(1, 0.35 + hC * 0.85));
        const grit = Math.max(0, Math.min(1, tileNoise(x / size, y / size, 64, 23.1)));
        detData[i4]     = Math.round(cav * 255);
        detData[i4 + 1] = Math.round(ao * 255);
        detData[i4 + 2] = Math.round(grit * 255);
        detData[i4 + 3] = Math.round(Math.max(0, Math.min(1, hC)) * 255);
      }
    }
    const normalMap = new DataTexture(normData, size, size, RGBAFormat);
    normalMap.wrapS = normalMap.wrapT = RepeatWrapping;
    normalMap.generateMipmaps = true;
    normalMap.minFilter = LinearMipmapLinearFilter;
    normalMap.magFilter = LinearFilter;
    normalMap.needsUpdate = true;

    const detailMap = new DataTexture(detData, size, size, RGBAFormat);
    detailMap.wrapS = detailMap.wrapT = RepeatWrapping;
    detailMap.generateMipmaps = true;
    detailMap.minFilter = LinearMipmapLinearFilter;
    detailMap.magFilter = LinearFilter;
    detailMap.needsUpdate = true;

    return { normalMap, detailMap };
  }
  const rockMaps = createRockDetailMaps(256);
  // Ground seen at grazing angles: anisotropic filtering keeps it sharp instead of smearing along the view
  rockMaps.normalMap.anisotropy = 8;
  rockMaps.detailMap.anisotropy = 8;

  // Seamless river ripple normal map
  function createRiverNormalMap(size = 256) {
    const hBuf = new Float32Array(size * size);
    function phash(ix, iy, p, seed) {
      const x = ((ix % p) + p) % p;
      const y = ((iy % p) + p) % p;
      const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
      return n - Math.floor(n);
    }
    function tnoise(u, v, px, py, seed) {
      const fx = u * px, fy = v * py;
      const ix = Math.floor(fx), iy = Math.floor(fy);
      const tx = fx - ix, ty = fy - iy;
      const ux = tx * tx * (3 - 2 * tx), uy = ty * ty * (3 - 2 * ty);
      const a = phash(ix, iy, px, seed), b = phash(ix + 1, iy, px, seed);
      const c = phash(ix, iy + 1, px, seed), d = phash(ix + 1, iy + 1, px, seed);
      return (a + (b - a) * ux) + ((c + (d - c) * ux) - (a + (b - a) * ux)) * uy;
    }
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++) {
        const u = x / size;
        const wx = (tnoise(u, v, 6, 6, 1.3) - 0.5) * 0.14;
        const wy = (tnoise(u, v, 6, 6, 5.7) - 0.5) * 0.14;
        const n1 = tnoise(u + wx, v + wy, 8, 5, 2.1) * 0.42;
        const n2 = tnoise(u - wy * 0.8, v + wx * 0.8, 16, 11, 7.9) * 0.30;
        const n3 = tnoise(u + wx * 0.5, v - wy * 0.5, 32, 24, 13.7) * 0.18;
        const n4 = tnoise(u, v, 64, 48, 21.3) * 0.10;
        hBuf[y * size + x] = n1 + n2 + n3 + n4;
      }
    }
    const normData = new Uint8Array(size * size * 4);
    const str = 3.2;
    for (let y = 0; y < size; y++) {
      const ym = (y - 1 + size) % size, yp = (y + 1) % size;
      for (let x = 0; x < size; x++) {
        const xm = (x - 1 + size) % size, xp = (x + 1) % size;
        const dx = (hBuf[y * size + xm] - hBuf[y * size + xp]) * str;
        const dy = (hBuf[ym * size + x] - hBuf[yp * size + x]) * str;
        const invL = 1.0 / Math.hypot(dx, dy, 1.0);
        const i4 = (y * size + x) * 4;
        normData[i4] = Math.round((dx * invL * 0.5 + 0.5) * 255);
        normData[i4 + 1] = Math.round((dy * invL * 0.5 + 0.5) * 255);
        normData[i4 + 2] = Math.round((invL * 0.5 + 0.5) * 255);
        normData[i4 + 3] = 255;
      }
    }
    const tex = new DataTexture(normData, size, size, RGBAFormat);
    tex.wrapS = tex.wrapT = RepeatWrapping;
    tex.generateMipmaps = true;
    tex.minFilter = LinearMipmapLinearFilter;
    tex.magFilter = LinearFilter;
    tex.needsUpdate = true;
    return tex;
  }
  const riverNormalMap = createRiverNormalMap(256);
  riverNormalMap.anisotropy = 8;

  const terrGeo = new PlaneGeometry(940, 660, 240, 190);
  terrGeo.rotateX(-Math.PI / 2);
  // Draw near triangles first (PlaneGeometry rows run far to near), so hidden far slopes fail the depth test before shading
  function nearFirst(geo) {
    const idx = geo.index.array;
    const out = new idx.constructor(idx.length);
    const n = idx.length / 3;
    for (let t = 0; t < n; t++) out.set(idx.subarray((n - 1 - t) * 3, (n - t) * 3), t * 3);
    geo.index.array.set(out);
    geo.index.needsUpdate = true;
  }
  nearFirst(terrGeo);
  // Z stays uniform so the vertex shader can snap it to the world grid; X concentrates toward the valley floor
  {
    const pos = terrGeo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const ux = pos.getX(i) / 470.0;
      const wx = Math.sign(ux) * (Math.abs(ux) * 0.55 + Math.pow(Math.abs(ux), 2.0) * 0.45) * 470.0;
      pos.setX(i, wx);
    }
    pos.needsUpdate = true;
  }

  // Vertex code shared by the coarse and near meshes, so the near mesh can reproduce coarse vertices exactly
  const TERRAIN_VERT_GLSL = /* glsl */ `
    #define SHADOW_TAPS ${LOW_END ? 5 : 7}
    uniform float uTravelZ;
    uniform vec3 uSunDir;
    uniform float uPeakHeight;
    uniform float uCanyonWidth;
    uniform float uRiverAmt;
    uniform float uFloorMode;
    uniform float uClipBelow;
    varying vec3 vWorldPos;
    varying vec2 vWuv;
    varying vec3 vBaseN;
    varying vec2 vTerr;
    uniform float uCornice;
    ${NOISE_GLSL}
    ${MOUNTAIN_HEIGHT_GLSL}
    uniform float uTime;
    uniform float uCloudCover;
    // Drifting cloud shadow at a surface point (features of ~200 m, so per vertex is enough)
    float cloudShadow(vec3 wp, vec2 wuv) {
      if (uCloudCover < 0.06) return 1.0;
      float tC = (190.0 - wp.y) / max(uSunDir.y, 0.18);
      vec2 cUv = (wuv + uSunDir.xz * min(tC, 650.0)) * 0.0052 + vec2(uTime * 0.016, 0.0);
      float cRaw = smoothstep(0.28, 0.74, fbm2(cUv + vec2(3.1, -1.9)));
      return 1.0 - smoothstep(1.0 - uCloudCover * 1.08, 1.0 - uCloudCover * 1.08 + 0.34, cRaw) * 0.6;
    }
    // Height, normal, soft sun shadow (marched toward the sun) and crest prominence at xz, with a single heightfield call site
    float surfaceAt(vec2 xz, float eps, float fine, out vec3 n, out float shadow, out float crest) {
      vec2 wuv = vec2(xz.x, xz.y - uTravelZ);
      float hl = max(length(uSunDir.xz), 1e-3);
      vec2 sunH = uSunDir.xz / hl;
      float tanSun = uSunDir.y / hl;
      float h0 = 0.0, hx = 0.0, hz = 0.0;
      shadow = 1.0;
      crest = 0.0;
      n = vec3(0.0, 1.0, 0.0);
      // Taps 0-2: height and normal; 3-4 (snowy styles): 7 m up and down wind for crests; then the sun march
      int taps = uClipBelow > 0.5 ? 3 : 5 + SHADOW_TAPS;
      float t = 5.0;
      float ring = 0.0;
      for (int k = 0; k < 5 + SHADOW_TAPS; k++) {
        if (k >= taps) break;
        if (k >= 3 && k < 5 && uCornice < 0.5) continue;
        if (k == 5) {
          n = normalize(vec3(h0 - hx, eps, h0 - hz));
          crest = clamp((h0 - ring * 0.5) / 2.5, 0.0, 1.0);
          if (dot(n, uSunDir) < -0.15) { shadow = 0.0; break; }
          // Well outside the view: no sun march
          vec4 c = projectionMatrix * viewMatrix * vec4(xz.x, h0, xz.y, 1.0);
          if (abs(c.x) > c.w * 1.3 + 15.0 || abs(c.y) > c.w * 1.5 + 15.0) break;
        }
        vec2 o = k == 0 ? vec2(0.0) : (k == 1 ? vec2(eps, 0.0) : (k == 2 ? vec2(0.0, eps) : (k < 5 ? vec2(5.6, 4.2) * float(k * 2 - 7) : sunH * t)));
        float hk = evalPeakHeight(wuv + o, uPeakHeight, uCanyonWidth, uRiverAmt, uFloorMode, k < 3 ? fine : 0.0);
        if (k == 0) h0 = hk;
        else if (k == 1) hx = hk;
        else if (k == 2) hz = hk;
        else if (k < 5) ring += hk;
        else {
          // Biased by 0.6 m so metre-scale grooves don't self-shadow along the vertex grid
          shadow = min(shadow, smoothstep(-0.03, 0.08, (h0 + 0.6 + tanSun * t - hk) / t));
          // Baked styles' ridges are far and tall: the same taps reach ~650 m
          t *= uTerr.x > 0.5 ? ${LOW_END ? "3.2" : "2.25"} : ${LOW_END ? "2.1" : "1.85"};
        }
      }
      if (taps == 3) {
        n = normalize(vec3(h0 - hx, eps, h0 - hz));
        shadow = 0.55;
      }
      return h0;
    }
  `;

  const terrMat = new ShaderMaterial({
    transparent: true,
    uniforms: {
      ...U,
      uPeakHeight: { value: 1.12 },
      uCanyonWidth: { value: 1.0 },
      uRiverAmt: { value: 1.0 },
      uFloorMode: { value: 0.0 },
      uTreeAmt: { value: 0.85 },
      uGrassCol: { value: new Color(0.2, 0.18, 0.12) },
      uGrassCol2: { value: new Color(0.2, 0.18, 0.12) },
      uRockDark: { value: new Color(0.1, 0.1, 0.1) },
      uRockLight: { value: new Color(0.4, 0.4, 0.4) },
      uScreeCol: { value: new Color(0.35, 0.35, 0.35) },
      uVegLine: { value: 0.4 },
      uSnowCover: { value: 0 },
      uSnowSlope: { value: 0.3 },
      uWet: { value: 0 },
      uStrata: { value: 0 },
      uTerrace: { value: 0 },
      uPlateau: { value: 0 },
      uRockFine: { value: 1 },
      uRelief: { value: 1 },
      uIceAmt: { value: 0 },
      uSkyAmb: { value: 1 },
      uTurfSlope: { value: 0.12 },
      uJoint: { value: 0 },
      uCornice: { value: 0 },
      uMacro: { value: 0 },
      uLedges: { value: 0 },
      uBounceCol: { value: new Color(0.03, 0.03, 0.03) },
      uRockNormal: { value: rockMaps.normalMap },
      uRockDetail: { value: rockMaps.detailMap },
      uClipBelow: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      ${TERRAIN_VERT_GLSL}
      void main() {
        const float cellZ = 660.0 / 190.0;
        vec3 p = position;
        p.z += mod(uTravelZ, cellZ) - 300.0;
        vec3 n;
        float sh, cr;
        p.y = surfaceAt(p.xz, 0.85 + max(-p.z, 0.0) * 0.002, 0.0, n, sh, cr);
        vWuv = vec2(p.x, p.z - uTravelZ);
        vBaseN = n;
        vTerr = vec2(sh * cloudShadow(p, vWuv), cr);
        vec4 wp = modelMatrix * vec4(p, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uSunDir;
      uniform vec3 uSunCol;
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform vec3 uCloudDark;
      uniform float uCloudCover;
      uniform float uValleyMist;
      uniform float uPeakHeight;
      uniform float uCanyonWidth;
      uniform float uRiverAmt;
      uniform float uFloorMode;
      uniform float uSnowLine;
      uniform float uTreeAmt;
      uniform vec3 uGrassCol;
      uniform vec3 uGrassCol2;
      uniform vec3 uRockDark;
      uniform vec3 uRockLight;
      uniform vec3 uScreeCol;
      uniform float uVegLine;
      uniform float uSnowCover;
      uniform float uSnowSlope;
      uniform float uWet;
      uniform float uStrata;
      uniform float uRelief;
      uniform float uIceAmt;
      uniform float uSkyAmb;
      uniform float uTurfSlope;
      uniform float uJoint;
      uniform float uCornice;
      uniform float uMacro;
      uniform float uLedges;
      uniform vec3 uBounceCol;
      uniform sampler2D uRockNormal;
      uniform sampler2D uRockDetail;
      uniform vec4 uTerr;
      uniform sampler2D uTerrTex;
      uniform float uClipBelow;
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying vec3 vBaseN;
      varying vec2 vTerr;
      ${NOISE_GLSL}
      ${LOD_NOISE_GLSL}
      ${CORRIDOR_GLSL}
      ${NEAR_GLSL}
      ${AERIAL_GLSL}
      ${MIST_GLSL}

      // Eroded 3D relief: gradient (xyz, per metre) and value (w) of a ridged fbm whose finer octaves are damped
      // where the coarser ones are steep; octaves finer than the pixel fade out
      vec4 rockRelief(vec3 p, float fw, vec3 nrm) {
        // Only the gradient along the surface is used, so two tangent taps per octave suffice
        vec3 t1 = normalize(abs(nrm.y) < 0.9 ? cross(nrm, vec3(0.0, 1.0, 0.0)) : cross(nrm, vec3(1.0, 0.0, 0.0)));
        vec3 t2 = cross(nrm, t1);
        vec3 g = vec3(0.0);
        vec3 dsum = vec3(0.0);
        float v = 0.0;
        float a = 2.6;
        float f = 0.035;
        for (int i = 0; i < 4; i++) {
          float fade = 1.0 - smoothstep(0.12, 0.4, fw * f);
          if (fade <= 0.0) break;
          vec3 q = p * f + float(i) * 17.31;
          float n0 = vnoise3(q);
          vec3 dn = (t1 * (vnoise3(q + t1 * 0.25) - n0) + t2 * (vnoise3(q + t2 * 0.25) - n0)) * 4.0 * f;
          float c = 2.0 * n0 - 1.0;
          float sa = sqrt(c * c + 0.03);
          float r = 1.0 - sa;
          vec3 dr = -2.0 * c / sa * dn;
          float damp = 1.0 / (1.0 + dot(dsum, dsum) * 3.0);
          v += a * r * r * damp * fade;
          g += a * 2.0 * r * dr * damp * fade;
          dsum += a * dr;
          a *= 0.5;
          f *= 2.05;
        }
        return vec4(g, v / 4.8);
      }

      // Triplanar whiteout-blended normal map (no stretching on vertical cliffs)
      vec3 sampleTriplanarNormal(vec3 p, vec3 baseN, float scale) {
        vec3 w = pow(abs(baseN), vec3(4.0));
        w /= max(w.x + w.y + w.z, 0.001);
        vec3 tX = texture2D(uRockNormal, p.zy * scale).xyz * 2.0 - 1.0;
        vec3 tY = texture2D(uRockNormal, p.xz * scale).xyz * 2.0 - 1.0;
        vec3 tZ = texture2D(uRockNormal, p.xy * scale).xyz * 2.0 - 1.0;
        vec3 nX = vec3(0.0, tX.y, tX.x);
        vec3 nY = vec3(tY.x, 0.0, tY.y);
        vec3 nZ = vec3(tZ.x, tZ.y, 0.0);
        return normalize(baseN + nX * w.x + nY * w.y + nZ * w.z);
      }

      vec4 sampleTriplanarDetail(vec3 p, vec3 baseN, float scale) {
        vec3 w = pow(abs(baseN), vec3(4.0));
        w /= max(w.x + w.y + w.z, 0.001);
        return texture2D(uRockDetail, p.zy * scale) * w.x
             + texture2D(uRockDetail, p.xz * scale) * w.y
             + texture2D(uRockDetail, p.xy * scale) * w.z;
      }

      // Sedimentary beds by height above the floor, matching the 7 m terrace steps of the heightfield:
      // a soft shale slope under a cliff of harder sandstone, each layer its own colour
      vec3 strataCol(float hA, float fw) {
        float u = hA / 7.0 - 0.03;
        float layer = floor(u);
        float fr = u - layer;
        float h1 = hash12(vec2(layer, 3.1));
        float h2 = hash12(vec2(layer, 7.7));
        vec3 red = vec3(0.44, 0.16, 0.075);
        vec3 ochre = vec3(0.58, 0.35, 0.16);
        vec3 cream = vec3(0.68, 0.57, 0.42);
        vec3 mauve = vec3(0.36, 0.22, 0.19);
        vec3 cliffC = mix(mix(red, ochre, step(0.42, h1)), cream, step(0.8, h1));
        vec3 softC = mix(mauve, red * 0.85, h2);
        vec3 c = mix(softC, cliffC, smoothstep(0.34, 0.42, fr));
        // Thin dark lignite seams in some beds
        c *= 1.0 - 0.55 * step(0.72, hash12(vec2(layer, 5.5))) * smoothstep(0.035, 0.0, abs(fr - 0.12 - 0.1 * h2)) * (1.0 - smoothstep(0.2, 0.5, fw * 4.0));
        float bed = vnoise2(vec2(hA * 1.6, layer * 3.7));
        c *= mix(1.0, 0.8 + 0.32 * bed, 1.0 - smoothstep(0.25, 0.6, fw * 1.6));
        // Shadowed undercut where the soft bed weathers back under the caprock
        c *= 1.0 - 0.5 * smoothstep(0.24, 0.36, fr) * (1.0 - smoothstep(0.38, 0.44, fr)) * (1.0 - smoothstep(0.3, 0.8, fw / 7.0 * 6.0));
        c = mix(c, cream, smoothstep(0.88, 0.97, fr) * 0.18);
        return mix(vec3(dot(c, vec3(0.3, 0.55, 0.15))), c, 0.8);
      }

      void main() {
        // Planar clip at the water surface during the reflection pass
        if (uClipBelow > 0.5 && vWorldPos.y < -12.02) discard;
        #ifdef NEAR_PATCH
          if (nearInside(vWorldPos.xz) < -1.0) discard;
        #else
          if (uClipBelow < 0.5 && nearInside(vWorldPos.xz) >= 1.0) discard;
        #endif
        vec3 toCam = cameraPosition - vWorldPos;
        float tHit = length(toCam);
        vec3 V = toCam / tHit;
        vec3 rd = -V;
        float dist = length(toCam.xz);
        bool fullDetail = uClipBelow < 0.5;
        // World size of a pixel: anything finer than about a third of it is faded out
        float fwW = max(length(fwidth(vWuv)), 1e-4);
        #define AF(f) (1.0 - smoothstep(0.18, 0.5, fwW * (f)))

        vec3 baseN = normalize(vBaseN);
        float edgeJit = (vnoise2(vWuv * 1.7) - 0.5) * 0.18 * AF(1.7) + (vnoise2(vWuv * 5.3) - 0.5) * 0.08 * AF(5.3);
        float corridor = clamp(corridorMask(vWuv, uCanyonWidth, uRiverAmt, uFloorMode) + edgeJit, 0.0, 1.0);

        float hA = vWorldPos.y + 11.8;
        float relH = clamp(hA / max(mix(62.0, 175.0, uTerr.x) * uPeakHeight, 1.0), 0.0, 1.0);
        float slope = 1.0 - baseN.y;

        // Baked styles: curvature, water flow and the rock face uphill, read from the eroded heightfield
        bool bakedS = uTerr.x > 0.5;
        float flow = 0.0, conv = 0.0, rib = 0.0, gully = 0.0, cliffAbove = 0.0;
        vec2 sunAzB = normalize(uSunDir.xz + 1e-4);
        if (bakedS) {
          float Sm = uTerr.z * uPeakHeight * smoothstep(1.0, 20.0, hA);
          const float D = 3.0;
          vec2 tOff = vec2(uTerr.w, uTerr.w * 0.618);
          vec2 c = textureLod(uTerrTex, vWuv / uTerr.y + tOff, 0.0).rg;
          vec2 ex = textureLod(uTerrTex, (vWuv + vec2(D, 0.0)) / uTerr.y + tOff, 0.0).rg;
          vec2 wx = textureLod(uTerrTex, (vWuv - vec2(D, 0.0)) / uTerr.y + tOff, 0.0).rg;
          vec2 nz = textureLod(uTerrTex, (vWuv + vec2(0.0, D)) / uTerr.y + tOff, 0.0).rg;
          vec2 sz = textureLod(uTerrTex, (vWuv - vec2(0.0, D)) / uTerr.y + tOff, 0.0).rg;
          vec2 grad = vec2(ex.x - wx.x, nz.x - sz.x) / (2.0 * D);
          // Metres, positive in hollows
          float lap = (ex.x + wx.x + nz.x + sz.x - 4.0 * c.x) * Sm;
          rib = smoothstep(0.15, 1.2, -lap);
          gully = smoothstep(0.15, 1.2, lap);
          flow = c.y;
          conv = clamp(smoothstep(0.02, 0.12, c.y - 0.25 * (ex.y + wx.y + nz.y + sz.y)) + smoothstep(0.78, 0.93, c.y) * 0.6, 0.0, 1.0);
          // Steep rock straight uphill: the rise over the next 14 m
          vec2 up = grad / max(length(grad), 1e-6);
          cliffAbove = smoothstep(0.75, 1.3, (textureLod(uTerrTex, (vWuv + up * 14.0) / uTerr.y + tOff, 0.0).r - c.x) * Sm / 14.0);
        }

        vec3 tp = vec3(vWuv.x, vWorldPos.y, vWuv.y);
        vec4 detMacro = sampleTriplanarDetail(tp, baseN, 0.024);
        vec3 nMacro = sampleTriplanarNormal(tp, baseN, 0.024);
        vec4 detFine = detMacro;
        vec3 nFine = nMacro;
        // Fades in over a band rather than switching on at a distance, which drew a line sweeping toward the camera
        float fineW = fullDetail ? 1.0 - smoothstep(120.0, 165.0, dist) : 0.0;
        if (fineW > 0.0) {
          // Two differently scaled and offset copies blended by a slow noise, so the tile never repeats visibly
          float tileMix = smoothstep(0.3, 0.7, vnoise2(vWuv * 0.035));
          detFine = mix(detMacro, mix(sampleTriplanarDetail(tp, baseN, 0.095), sampleTriplanarDetail(tp + 37.0, baseN, 0.071), tileMix), fineW);
          nFine = normalize(mix(nMacro, mix(sampleTriplanarNormal(tp, baseN, 0.095), sampleTriplanarNormal(tp + 37.0, baseN, 0.071), tileMix), fineW));
        }
        float rockyN = smoothstep(0.08, 0.3, slope);
        vec3 N = normalize(mix(baseN, normalize(nMacro * 0.3 + nFine * 0.7), (0.18 + 0.5 * rockyN) * uRelief));
        // Eroded relief at 1.5-15 m on every surface, strongest on rock
        vec4 relief = vec4(0.0);
        if (fullDetail) relief = rockRelief(vec3(vWuv.x, vWorldPos.y, vWuv.y), max(length(fwidth(vWorldPos)), 1e-3), N);
        float reliefAmt = mix(0.15, 1.0, rockyN) * uRelief;
        N = normalize(N - (relief.xyz - N * dot(relief.xyz, N)) * reliefAmt);

        float detailCav = detMacro.r * 0.52 + detFine.r * 0.48;
        float detailAO = detMacro.g * 0.58 + detFine.g * 0.42;
        float fineGrit = detFine.b;
        float big = vnoise2(vWuv * 0.011 + 1.7);
        float mid = vnoise2(vWuv * 0.06 + 3.1);
        float streak = vnoise2(vec2(vWuv.y * 0.11 + vWuv.x * 0.03, hA * 0.02));

        // Bare rock: tone from large patches and cavities; dark water/lichen streaks run down the cliffs
        float cliff = smoothstep(0.14, 0.36, slope + (mid - 0.5) * 0.1);
        float tone = clamp(0.5 + (big - 0.5) * 0.9 + (detMacro.b - 0.5) * 0.6 + (detailCav - 0.5) * 0.7, 0.0, 1.0);
        vec3 rock = mix(uRockDark, uRockLight, tone);
        if (bakedS) {
          // Dark exposed ribs, paler weathered hollows, warped beds about 2 m thick, lichen on lit rock below the snow
          float steepR = smoothstep(0.25, 0.55, slope);
          tone = clamp(tone - 0.3 * rib * steepR + 0.2 * gully * (1.0 - steepR), 0.0, 1.0);
          rock = mix(uRockDark, uRockLight, tone * tone);
          float bedU = (hA + dot(vWuv, vec2(0.21, -0.13)) + (vnoise2(vWuv * 0.018) - 0.5) * 9.0) * 0.45;
          rock *= mix(1.0, 0.82 + 0.34 * vnoise2(vec2(bedU, 7.3)), steepR * AF(0.45));
          float lichen = smoothstep(0.62, 0.78, vnoise2(vWuv * 0.4) * 0.6 + detailCav * 0.4) * (1.0 - steepR * 0.6) * (1.0 - smoothstep(uSnowLine - 0.1, uSnowLine, relH));
          rock = mix(rock, vec3(0.16, 0.14, 0.085) * (0.8 + 0.4 * fineGrit), lichen * 0.35 * AF(0.4));
        }
        // Jointed blocks: 3D cells of a warped, tilted lattice cut the faces into planes, each leaning its own way
        if (uJoint > 0.0 && fullDetail && cliff > 0.01) {
          vec3 wq = vec3(vWuv.x, hA, vWuv.y);
          vec3 bw = vec3(vnoise3(wq * 0.06), vnoise3(wq * 0.06 + 5.7), vnoise3(wq * 0.13 + 2.3)) - 0.5;
          vec3 bp = wq + bw * vec3(10.0, 9.0, 10.0);
          bp = vec3(dot(bp.xz, vec2(0.8, 0.6)), bp.y, dot(bp.xz, vec2(-0.6, 0.8))) / vec3(8.0, 11.0, 8.0);
          bp.xz += floor(bp.y) * vec2(0.37, 0.61);
          vec3 cell = floor(bp);
          vec3 e3 = 0.5 - abs(fract(bp) - 0.5);
          // Mostly a turn about the vertical (vertical joints), a little lean; eased flat at the joints
          vec3 tilt = (hash33(cell) - 0.5) * vec3(1.0, 0.35, 1.0);
          float fadeB = AF(0.2) * cliff * uJoint * smoothstep(0.0, 0.1, min(e3.x, min(e3.y, e3.z)));
          N = normalize(N + (tilt - N * dot(tilt, N)) * 0.8 * fadeB);
          rock *= 1.0 + fadeB * 0.16 * (hash13(cell + 3.1) - 0.5);
        }
        rock *= mix(1.0, 0.55 + 0.55 * smoothstep(0.28, 0.72, streak), cliff * 0.75);
        // Joint notches down the walls: a shaded V-groove a few metres wide with a lit lip, not a line
        float notch = 0.0;
        if (uJoint > 0.0 && fullDetail && cliff > 0.01) {
          vec2 jq = vec2((vWuv.y + vWuv.x * 0.3) * 0.075 + big * 2.0, hA * 0.006);
          vec2 j0 = creaseD(vnoise2d(jq), 0.0);
          float fadeJ = AF(0.6) * cliff * uJoint * smoothstep(0.1, 0.5, vnoise2(vec2(jq.x * 0.5, hA * 0.03)));
          vec2 sN = smoothstepD(0.62, 0.95, j0);
          notch = sN.x * fadeJ;
          float dNotch = sN.y * 0.075;
          vec3 jDir = normalize(vec3(0.3, 0.0, 1.0));
          N = normalize(N - (jDir - N * dot(jDir, N)) * dNotch * 2.2 * fadeJ);
          rock *= 1.0 - 0.32 * notch;
        }
        // Macro structure that holds up at mid distance: buttresses and couloirs down the fall line, ledges across it
        float couloir = 0.0, ledge = 0.0;
        if (uMacro > 0.0 && fullDetail && cliff > 0.01) {
          // Projected along the fall line: the two nearest of four horizontal directions 45 degrees apart
          float sA = mod(atan(baseN.z, baseN.x), 3.14159265) / 0.78539816;
          float iA = floor(sA);
          float wA = smoothstep(0.25, 0.75, sA - iA);
          // Couloirs widen toward their foot
          // (baked styles: wide, soft grooves; their relief already carries the real gullies, so thin creases read as drawn lines)
          float cLo = (bakedS ? 0.62 : 0.86) - 0.1 * (1.0 - relH);
          vec3 dN = vec3(0.0);
          float hR = 0.0;
          for (int k = 0; k < 2; k++) {
            float wk = k == 0 ? 1.0 - wA : wA;
            if (wk < 0.01) continue;
            float idx = mod(iA + float(k), 4.0);
            float ang = idx * 0.78539816;
            vec2 perp = vec2(-sin(ang), cos(ang));
            float acr = dot(vWuv, perp);
            float u = acr * 0.055 + vnoise2(vec2(acr * 0.012, hA * 0.01) + idx * 7.3) * 1.5;
            // Broad buttresses from the noise, narrow V-couloirs at its creases
            vec3 n0 = vnoise2d(vec2(u, hA * 0.006 + idx * 3.1));
            vec2 c0 = smoothstepD(cLo, 0.99, creaseD(n0, 0.0));
            dN += vec3(perp.x, 0.0, perp.y) * (n0.y * 0.5 - c0.y * 0.35) * 0.055 * wk;
            hR += c0.x * wk;
          }
          float fadeM = AF(0.055) * cliff * uMacro;
          N = normalize(N - (dN - N * dot(dN, N)) * 7.0 * fadeM);
          couloir = hR * fadeM;
          // Ledges: short ragged shelves across the face (creases of a flattened noise), each over a shaded riser
          float lq = hA * 0.28 + vnoise2(vWuv * 0.03) * 1.0;
          vec2 lp = vec2((vWuv.x + vWuv.y) * 0.012, lq);
          vec2 lD = creaseD(vnoise2d(lp), 1.0);
          float l0 = lD.x;
          float l1 = l0 + lD.y * 0.2;
          float lFade = (1.0 - smoothstep(0.1, 0.3, fwidth(lq))) * smoothstep(0.55, 0.75, vnoise2(lp * vec2(9.0, 0.7) + 3.0)) * cliff * uLedges * smoothstep(30.0, 70.0, dist);
          ledge = smoothstep(0.82, 0.96, l0 + (detFine.r - 0.5) * 0.12) * lFade;
          float riser = smoothstep(0.82, 0.96, l1) * (1.0 - ledge) * lFade;
          N = normalize(N + vec3(0.0, 1.4, 0.0) * ledge);
          float band = vnoise2(vec2(vWuv.x + vWuv.y, hA * 2.5) * 0.02 + 1.9);
          rock *= (1.0 - (bakedS ? 0.12 : 0.4) * couloir) * (1.0 - 0.45 * riser) * mix(1.0, 0.7 + 0.6 * band, fadeM);
        }
        vec3 strata = vec3(0.0);
        if (uStrata > 0.001) {
          // Runoff washes each band's colour down the slope in streaks
          // Runoff washes each band's colour down over the one below in soft streaks (a blend, not a shifted edge)
          float bleed = smoothstep(0.35, 0.9, vnoise2(vec2((vWuv.y + vWuv.x * 0.3) * 0.3, hA * 0.04))) * smoothstep(0.06, 0.2, slope);
          float hBed = bedWarp(hA, vWuv);
          strata = mix(strataCol(hBed, fwidth(hBed)), strataCol(hBed + 1.8, fwidth(hBed)), bleed * 0.55) * (0.8 + 0.35 * tone);
          // Each bed mottles in tone along its length
          strata *= 0.86 + 0.28 * vnoise2(vec2((vWuv.x + vWuv.y) * 0.045, hBed * 0.12 + 3.7));
          float steepS = smoothstep(0.2, 0.5, slope);
          // Fine laminations inside each bed, wavy and broken
          float lam = vnoise2(vec2(hBed * 2.6 + vnoise2(vWuv * 0.05) * 2.0, (vWuv.x + vWuv.y) * 0.08));
          strata *= mix(1.0, 0.86 + 0.26 * lam, AF(2.6) * steepS);
          // Cross-bedding in the sandstone: fine slanted sets
          float xb = vnoise2(vec2((vWuv.x - vWuv.y) * 0.9 + hBed * 1.7, hBed * 0.35));
          strata *= mix(1.0, 0.9 + 0.2 * xb, AF(1.7) * steepS);
          // Desert varnish: dark streaks run down the cliffs from their rims
          float varn = smoothstep(0.55, 0.85, vnoise2(vec2((vWuv.x + vWuv.y) * 0.32, hBed * 0.025))) * smoothstep(0.3, 0.6, slope);
          strata *= 1.0 - 0.38 * varn * (0.6 + 0.4 * vnoise2(vec2((vWuv.x + vWuv.y) * 1.4, hBed * 0.1)));
          // Grain: pits and grit of the rock texture, so the faces don't read as smooth paint
          strata *= 0.78 + 0.32 * detailCav + 0.15 * (fineGrit - 0.5);
          rock = mix(rock, strata, uStrata * (1.0 - corridor));
        }
        float blockTop = 0.0, blockSh = 0.0, blockAO = 0.0;
        if (uStrata > 0.001 && fullDetail) {
          // Rills: runnels down the soft clay slopes between the caprocks, a fine set and a coarse set that holds at distance
          float soft = 1.0 - smoothstep(0.3, 0.4, fract(bedWarp(hA, vWuv) / 7.0 - 0.03));
          vec3 rDir = normalize(vec3(0.3, 0.0, 1.0));
          for (int k = 0; k < 2; k++) {
            float rf = k == 0 ? 0.55 : 0.17;
            vec2 rq = vec2((vWuv.y + vWuv.x * 0.3) * rf + vnoise2(vec2(vWuv.y * 0.04, hA * 0.05) + float(k) * 3.7) * 3.0, hA * 0.04 * rf / 0.55);
            vec2 rD = creaseD(vnoise2d(rq), 0.0);
            float r0 = rD.x;
            float fadeR = AF(rf * 2.0) * soft * smoothstep(0.08, 0.25, slope) * uStrata * (1.0 - corridor) * (k == 0 ? 1.0 : 1.6);
            N = normalize(N - (rDir - N * dot(rDir, N)) * rD.y * rf * 0.5 * fadeR);
            rock *= 1.0 - 0.18 * r0 * r0 * fadeR;
          }
          // Fallen caprock: angular blocks strewn on the gentler slopes below the walls, a lit top over a cast shadow
          float bArea = smoothstep(0.03, 0.1, slope) * (1.0 - smoothstep(0.22, 0.32, slope)) * smoothstep(30.0, 3.0, hA) * uStrata * (1.0 - corridor);
          if (bArea > 0.01) {
            vec2 bq = vWuv / 3.5;
            vec2 bc = floor(bq);
            vec3 bh = hash33(vec3(bc, 9.1));
            float rad = mix(0.1, 0.32, bh.z * bh.z);
            float ang = bh.x * 6.2832;
            mat2 rot = mat2(cos(ang), sin(ang), -sin(ang), cos(ang));
            vec2 c0 = 0.3 + bh.xy * 0.4;
            vec2 asp = vec2(mix(0.75, 1.35, fract(bh.x * 7.0)), 1.0);
            vec2 d = rot * (fract(bq) - c0) / rad * asp;
            float present = step(bh.y, bArea * 0.22) * AF(1.0 / 3.5 / 0.3) * smoothstep(25.0, 40.0, dist);
            vec2 ad = abs(d);
            float box = max(ad.x * 0.8 + ad.y * 0.35, ad.y * 0.9 + ad.x * 0.3);
            float inB = (1.0 - smoothstep(0.9, 1.0, box)) * present;
            // Facet of the block under the pixel: planes leaning out from a flat top
            vec2 fd = ad.x * 0.8 + ad.y * 0.35 > ad.y * 0.9 + ad.x * 0.3 ? vec2(sign(d.x), 0.0) : vec2(0.0, sign(d.y));
            fd = fd * rot;
            vec2 hd = fd * smoothstep(0.45, 0.8, box) * 1.3 + (d * rot) * 0.35;
            vec3 bn = normalize(vec3(hd.x, 1.0, hd.y));
            N = normalize(mix(N, bn, inB * 0.6));
            vec2 sAz = normalize(uSunDir.xz + 1e-4);
            vec2 ds = rot * (fract(bq) - c0 + sAz * rad * 1.6) / rad * asp;
            vec2 ads = abs(ds);
            float sh = (1.0 - smoothstep(0.85, 1.05, max(ads.x * 0.8 + ads.y * 0.35, ads.y * 0.9 + ads.x * 0.3))) * present * (1.0 - inB);
            blockTop = inB;
            blockSh = sh;
            // Contact shade around the foot of the block
            float ring = (1.0 - smoothstep(1.0, 1.5, box)) * (1.0 - inB) * present;
            rock = mix(rock * (1.0 - 0.2 * ring), mix(rock, vec3(0.62, 0.53, 0.41), 0.6) * (0.9 + 0.2 * bh.y), inB);
            blockAO = ring;
          }
        }
        rock *= (0.7 + 0.42 * detailAO) * (0.55 + 0.9 * relief.w) * (1.0 - 0.45 * uWet * cliff);

        float pebble = 0.5 + ((vnoise2(vWuv * 2.7) - 0.5) * 0.6 * AF(2.7) + (fineGrit - 0.5) * 0.5);
        vec3 scree = uScreeCol * (0.7 + 0.6 * pebble) * (0.85 + 0.3 * big);
        vec3 albedo = rock;

        // Gentle ground: turf (or sand) low down, stony soil higher up, rock outcrops breaking through
        float flatG = 1.0 - smoothstep(uTurfSlope - 0.08, uTurfSlope + 0.03, slope + (mid - 0.5) * 0.12 + (detailCav - 0.5) * 0.06 + (baseN.y - N.y) * 0.35);
        float turfN = 0.5 + (vnoise2(vWuv * 0.37) - 0.5) * 0.5 + (vnoise2(vWuv * 2.3) - 0.5) * 0.35 * AF(2.3) + (fineGrit - 0.5) * 0.3;
        vec3 turf = mix(uGrassCol, uGrassCol2, smoothstep(0.25, 0.8, big * 0.55 + mid * 0.45)) * (0.75 + 0.5 * turfN);
        float vegZone = smoothstep(uVegLine + 0.06, uVegLine - 0.06, relH + (big - 0.5) * 0.18);
        vec3 ground = mix(scree * 0.85, turf, vegZone);
        float grassCov = 0.0;
        if (bakedS) {
          // Meadows: lusher where water collects and on shaded slopes, breaking into turf islands among soil and stones higher up
          float moist = clamp(0.5 + 0.7 * (flow - 0.62) + 0.35 * gully - 0.4 * rib - 0.18 * dot(baseN.xz, sunAzB), 0.0, 1.0);
          float patchN = vnoise2(vWuv * 0.13) * 0.6 + vnoise2(vWuv * 0.5) * 0.4 * AF(0.5);
          vec3 g = mix(uGrassCol2, uGrassCol, smoothstep(0.3, 0.75, moist + (patchN - 0.5) * 0.45)) * (0.8 + 0.4 * turfN);
          g = mix(g, vec3(dot(g, vec3(0.3, 0.55, 0.15))), 0.25);
          float thin = smoothstep(uVegLine - 0.22, uVegLine + 0.02, relH + (big - 0.5) * 0.12 + 0.08 * rib - 0.06 * moist);
          grassCov = smoothstep(0.35, 0.65, (1.0 - thin) + (patchN - 0.5) * 0.6 + (fineGrit - 0.5) * 0.3 * AF(2.0));
          vec3 bare = mix(vec3(0.1, 0.085, 0.065) * (0.8 + 0.4 * pebble), scree * 0.85, 0.4 + 0.6 * thin);
          ground = mix(bare, g, grassCov);
        }
        float outcrop = smoothstep(0.64, 0.78, mid * 0.6 + detailCav * 0.4 + (bakedS ? 0.25 * rib : 0.0)) * (1.0 - uStrata);
        ground = mix(ground, rock, outcrop * 0.8);
        if (uStrata > 0.001) ground = mix(ground, mix(strata, ground, 0.35), uStrata * (1.0 - corridor) * smoothstep(3.0, 9.0, hA));
        albedo = mix(albedo, ground, flatG * (1.0 - blockTop)) * (1.0 - 0.2 * blockAO * flatG);

        // Talus cones at the foot of the walls, one under each gully: pale broken rock at its angle of repose
        float fanN = vnoise2(vec2((vWuv.y + vWuv.x * 0.3) * 0.075 + big * 2.0, hA * 0.01));
        float talus = smoothstep(0.06, 0.14, slope) * (1.0 - smoothstep(0.3, 0.42, slope)) * smoothstep(0.42, 0.12, relH);
        talus *= smoothstep(0.18 + relH * 1.6, 0.36 + relH * 1.6, 1.0 - abs(fanN * 2.0 - 1.0) + (mid - 0.5) * 0.3) * (1.0 - uStrata * 0.4);
        if (bakedS) {
          // Scree at its angle of repose below steep rock, thickest where rockfall and water converge
          float repose = smoothstep(0.05, 0.12, slope) * (1.0 - smoothstep(0.24, 0.34, slope));
          float apron = repose * max(cliffAbove, smoothstep(0.6, 0.88, flow) * 0.5) * (0.6 + 0.6 * conv);
          talus = smoothstep(0.25, 0.6, apron + (mid - 0.5) * 0.25 + (pebble - 0.5) * 0.15) * (1.0 - corridor);
          scree *= mix(1.05, 0.8, cliffAbove);
        }
        albedo = mix(albedo, scree, talus);

        // Conifer stands seen from far: dark stippled patches with ragged edges, never single shapes
        float treeZone = smoothstep(0.36, 0.10, relH) * smoothstep(0.44, 0.18, slope) * smoothstep(0.16, 0.0, corridor) * uTreeAmt;
        // Baked styles: forest climbs the lower slopes and leaves the valley meadows open
        if (bakedS) treeZone *= smoothstep(0.05, 0.12, slope) * smoothstep(0.02, 0.07, relH);
        if (treeZone > 0.001) {
          float stands = vnoise2(vWuv * 0.09) * 0.6 + vnoise2(vWuv * 0.31) * 0.4;
          float stipple = 0.5 + (vnoise2(vWuv * 4.5) * 0.5 + vnoise2(vWuv * 11.0) * 0.5 - 0.5) * AF(4.5);
          float canopy = smoothstep(0.42, 0.62, stands + (stipple - 0.5) * 0.25);
          vec3 pineCol = bakedS ? mix(vec3(0.016, 0.036, 0.018), vec3(0.045, 0.08, 0.035), stipple) : mix(vec3(0.008, 0.016, 0.012), vec3(0.03, 0.05, 0.035), stipple);
          albedo = mix(albedo, pineCol, treeZone * canopy);
        }

        // Valley floor surfaces (0 river gravel bars, 1 dry wash, 2 path, 3 holloway)
        float hollowayAO = 1.0;
        if (uFloorMode < 0.5) {
          float rDx = abs(vWuv.x - corridorCenter(vWuv.y)) / max(uCanyonWidth, 0.5);
          float beach = 1.0 - beachRamp(vWuv, rDx - edgeJit * 6.0, riverHalfW(vWuv, uRiverAmt));
          // Gravel bars swap banks and pinch out along the river; elsewhere the turf runs down to the water
          float side = sign(vWuv.x - corridorCenter(vWuv.y));
          float barW = smoothstep(0.3, 0.65, vnoise2(vec2(vWuv.y * 0.011, side * 3.7)) + (mid - 0.5) * 0.3);
          float bar = max(smoothstep(mix(0.7, 0.15, barW), mix(0.85, 0.5, barW), corridor), beach * barW * smoothstep(0.3, 0.6, beach + (pebble - 0.5) * 0.5)) * max(flatG, smoothstep(0.03, 0.25, corridor));
          float cutBank = smoothstep(0.04, 0.3, corridor) * (1.0 - bar) * (1.0 - uSnowCover);
          albedo = mix(albedo, mix(ground * 0.75, vec3(0.075, 0.065, 0.05), 0.4 + 0.3 * pebble), cutBank * 0.85);
          // Beach: cobble and sand patches, darker and wet toward the water, a debris line at flood level, turf creeping in on top
          float hW = vWorldPos.y + 12.0;
          float pn = vnoise2(vWuv * 0.09 + 2.0) * 0.6 + vnoise2(vWuv * 0.33 + 5.0) * 0.4;
          vec3 cobble = mix(vec3(0.2, 0.195, 0.185), vec3(0.46, 0.45, 0.42), pebble) * (0.85 + 0.3 * big);
          vec3 sand = vec3(0.44, 0.41, 0.36) * (0.9 + 0.2 * fineGrit);
          vec3 gravel = mix(cobble, sand, smoothstep(0.5, 0.72, pn));
          gravel *= mix(0.6, 1.0, smoothstep(0.03, 0.5, hW + (mid - 0.5) * 0.3));
          gravel *= 1.0 - 0.3 * smoothstep(0.12, 0.0, abs(hW - 0.75 - (big - 0.5) * 0.8)) * AF(0.5);
          float creep = smoothstep(0.55, 0.8, vnoise2(vWuv * 0.21 + 8.0) + (fineGrit - 0.5) * 0.2) * smoothstep(0.35, 1.0, hW) * (1.0 - uSnowCover);
          albedo = mix(albedo, gravel, bar * 0.9 * (1.0 - creep));
          // Scattered dark boulders along the waterline
          vec2 bq = vWuv / 1.3;
          vec3 bh = hash33(vec3(floor(bq), 5.3));
          float boulder = (1.0 - smoothstep(0.12, 0.2 + 0.12 * bh.z, length(fract(bq) - 0.3 - bh.xy * 0.4))) * step(bh.z, 0.3) * smoothstep(0.9, 0.2, hW) * smoothstep(0.03, 0.2, corridor) * AF(1.0 / 1.3 / 0.25) * (1.0 - uSnowCover);
          albedo = mix(albedo, vec3(0.05, 0.048, 0.045) * (0.8 + 0.4 * fineGrit), boulder * 0.9);
        } else if (uFloorMode > 0.5 && uFloorMode < 1.5) {
          float bedMask = smoothstep(0.08, 0.55, corridor);
          float cobble = 0.5 + (vnoise2(vWuv * 1.45) - 0.5) * 0.55 * AF(1.45) + (detFine.r - 0.5) * 0.45;
          float braid = fbm2(vec2(vWuv.x * 0.16, vWuv.y * 0.045));
          vec3 dryCobble = mix(vec3(0.32, 0.30, 0.27), vec3(0.58, 0.54, 0.48), smoothstep(0.22, 0.78, cobble * 0.65 + braid * 0.35));
          float dryWash = smoothstep(0.62, 0.96, corridor) * (0.45 + 0.55 * (1.0 - braid));
          dryCobble = mix(dryCobble, vec3(0.22, 0.20, 0.18), dryWash * 0.52 * (1.0 - uStrata * 0.7));
          dryCobble *= mix(vec3(1.0), uGrassCol2 * 1.7, uStrata * 0.8);
          // Cracked mud in the low channels, pebble speckle on the bars
          float crackM = 0.0;
          if (uStrata > 0.5 && dryWash * bedMask > 0.01 && fwW < 0.5 && dist < 35.0) {
            vec2 mq = vWuv * 0.7;
            vec2 mi = floor(mq);
            vec2 mf = fract(mq);
            float m1 = 8.0, m2 = 8.0;
            for (int k = 0; k < 9; k++) {
              vec2 o = vec2(float(k - (k / 3) * 3) - 1.0, float(k / 3) - 1.0);
              vec2 r = o + hash33(vec3(mi + o, 1.7)).xy - mf;
              float d2 = dot(r, r);
              if (d2 < m1) { m2 = m1; m1 = d2; } else if (d2 < m2) m2 = d2;
            }
            crackM = (1.0 - smoothstep(0.0, 0.12, sqrt(m2) - sqrt(m1))) * AF(0.7) * dryWash * smoothstep(35.0, 18.0, dist);
          }
          vec3 mudCol = mix(uGrassCol2, vec3(0.62, 0.56, 0.48), 0.5) * mix(vec3(1.0), vec3(1.05, 0.95, 0.85), uStrata);
          dryCobble = mix(dryCobble, mudCol * (1.0 - crackM * 0.5), dryWash * 0.75);
          dryCobble *= 1.0 - 0.3 * smoothstep(0.75, 0.9, hash12(floor(vWuv * 5.0))) * AF(5.0) * (1.0 - dryWash);
          albedo = mix(albedo, dryCobble * (0.65 + 0.55 * detailAO), bedMask * 0.92);
        } else if (uFloorMode >= 1.5 && uFloorMode < 2.5) {
          float pathCore = smoothstep(0.28, 0.72, corridor);
          float pathVerge = smoothstep(0.06, 0.38, corridor) * (1.0 - pathCore * 0.6);
          float offCenter = abs(vWuv.x - corridorCenter(vWuv.y));
          float tracks = smoothstep(0.55, 0.12, abs(offCenter - 0.85)) * pathCore;
          float grit = 0.5 + (vnoise2(vWuv * 9.0) * 0.5 + vnoise2(vWuv * 23.0) * 0.3 - 0.4) * AF(9.0) + (fineGrit - 0.5) * 0.2;
          vec3 dirtCol = mix(vec3(0.3, 0.25, 0.19), vec3(0.42, 0.36, 0.27), grit);
          dirtCol = mix(dirtCol, uGrassCol * (0.82 + 0.2 * grit), uStrata);
          dirtCol = mix(dirtCol, dirtCol * 0.62, tracks * (0.38 - 0.26 * uStrata));
          vec3 vergeCol = mix(vec3(0.18, 0.20, 0.12), vec3(0.32, 0.29, 0.23), detFine.r);
          albedo = mix(albedo, vergeCol, pathVerge * 0.75 * (1.0 - uStrata));
          albedo = mix(albedo, dirtCol * (0.72 + 0.42 * detailAO), pathCore * 0.94);
        } else if (uFloorMode >= 2.5) {
          float dxH = abs(vWuv.x - corridorCenter(vWuv.y)) / max(uCanyonWidth, 0.5);
          float hwFloor = smoothstep(0.48, 0.84, corridor);
          float hwBank = smoothstep(9.5, 4.2, dxH) * (1.0 - hwFloor * 0.85) * smoothstep(0.12, 0.55, slope + 0.18);
          float mossN = vnoise2(vWuv * 0.65) * 0.6 + vnoise2(vWuv * 1.9) * 0.4;
          vec3 earthBank = mix(vec3(0.11, 0.085, 0.06), vec3(0.045, 0.12, 0.042), smoothstep(0.28, 0.72, mossN));
          float flagstone = smoothstep(0.45, 0.78, vnoise2(vWuv * vec2(0.85, 0.55)));
          vec3 laneCol = mix(vec3(0.09, 0.082, 0.072), vec3(0.24, 0.23, 0.21), flagstone * 0.68) * (0.62 + 0.52 * detailAO);
          albedo = mix(albedo, earthBank, hwBank * 0.88);
          albedo = mix(albedo, laneCol, hwFloor * 0.95);
          hollowayAO = 1.0 - smoothstep(0.15, 0.85, corridor) * 0.42;
        }

        // Snow lies above the snow line (everywhere in winter) wherever the detailed surface is flat enough to hold it,
        // so ledges inside cliffs catch it and steep faces stay bare
        float snowAlt = smoothstep(uSnowLine - 0.06, uSnowLine + 0.12, relH + (big - 0.5) * 0.16 + (streak - 0.5) * 0.12);
        snowAlt = max(snowAlt, uSnowCover);
        float ny = mix(baseN.y, N.y, 0.2);
        float snowMask = snowAlt * smoothstep(0.93 - uSnowSlope, 1.05 - uSnowSlope, ny + (detailCav - 0.5) * 0.12 + (0.35 - relief.w) * 0.4 + (big - 0.5) * 0.06);
        snowMask = max(snowMask, snowAlt * clamp(ledge * 0.8 + couloir * 1.3 * smoothstep(0.8, 0.45, slope) - 0.15, 0.0, 1.0));
        if (bakedS) {
          float sN = (vnoise2(vWuv * 0.045) - 0.5) * 0.10 + (vnoise2(vWuv * 0.21) - 0.5) * 0.05 * AF(0.21) + (vnoise2(vWuv * 0.9) - 0.5) * 0.03 * AF(0.9);
          float alt = relH + sN - 0.06 * dot(baseN.xz, sunAzB) + 0.05 * gully + 0.04 * flow - 0.06 * rib;
          snowAlt = max(smoothstep(uSnowLine - 0.05, uSnowLine + 0.07, alt), uSnowCover);
          // Holds below about 37 degrees, steeper in packed gullies; wind strips the ribs and crests
          float hold = 0.22 + 0.16 * gully + 0.10 * conv - 0.10 * rib - 0.08 * vTerr.y * (1.0 - uCornice);
          float sl = 1.0 - mix(baseN.y, N.y, 0.35);
          float cover = (1.0 - smoothstep(hold - 0.09, hold + 0.05, sl + sN * 0.8)) * snowAlt;
          // Thin snow fills the cavities first and leaves the bumps poking through
          snowMask = smoothstep(0.15, 0.65, cover + (0.5 - detailCav) * 0.35 + (0.4 - relief.w) * 0.3);
          snowMask = max(snowMask, snowAlt * clamp(ledge * 0.8 + couloir * 1.3 * smoothstep(0.8, 0.45, slope) - 0.15, 0.0, 1.0));
        }
        // Hanging glaciers on high benches
        float iceMask = uIceAmt * smoothstep(uSnowLine + 0.04, uSnowLine + 0.26, relH) * smoothstep(0.2, 0.36, slope) * smoothstep(0.75, 0.5, slope) * smoothstep(0.42, 0.62, big);
        // Glaciers sit in the hollows
        if (bakedS) iceMask *= smoothstep(0.3, 0.7, conv + gully * 0.5);
        // Transverse crevasses: short dark-blue clefts across the fall line, broken into segments
        vec3 iceCol = vec3(0.62, 0.74, 0.82);
        if (iceMask > 0.001) {
          float alongW = vWuv.y + vWuv.x * 0.3;
          float crevasse = 1.0 - abs(vnoise2(vec2(hA * 0.22 + vnoise2(vec2(alongW * 0.03, hA * 0.02)) * 2.0, alongW * 0.02)) * 2.0 - 1.0);
          crevasse *= smoothstep(0.45, 0.6, vnoise2(vec2(alongW * 0.09, hA * 0.1)));
          iceCol = mix(iceCol, vec3(0.2, 0.34, 0.45), smoothstep(0.8, 0.95, crevasse) * AF(1.0));
        }
        // A trodden path through the snow
        float trodden = uSnowCover * step(1.5, uFloorMode) * step(uFloorMode, 2.5) * smoothstep(0.3, 0.75, corridor);
        vec3 snowCol = vec3(0.86, 0.885, 0.92) * (0.94 + 0.06 * fineGrit) * (1.0 - trodden * 0.12);
        // Thin snow at the edges reads greyer instead of ending on a hard white cut
        if (bakedS) snowCol *= 1.0 - 0.1 * (1.0 - smoothstep(0.35, 0.9, snowMask));

        // Snow surface: smoothed relief plus wind ripples (sastrugi) near the camera
        vec3 Nsnow = normalize(mix(baseN, N, 0.3 + 0.5 * clamp(couloir + ledge, 0.0, 1.0)));
        if (fullDetail && snowMask > 0.01) {
          vec2 wd = vec2(0.8, 0.6);
          float ph = dot(vWuv, wd) * 1.7 + vnoise2(vWuv * 0.21) * 7.0 + vnoise2(vWuv * 0.07 + 2.0) * 9.0;
          vec2 g = wd * cos(ph) * 0.07 * smoothstep(0.3, 0.7, vnoise2(vWuv * 0.05 + 5.0)) * AF(0.27) * (1.0 - trodden);
          Nsnow = normalize(Nsnow - vec3(g.x, 0.0, g.y));
        }
        N = normalize(mix(N, Nsnow, snowMask));
        // Cornices: on crests the snow rolls over into a rounded lip on the lee side, its underside in blue shade
        if (uCornice > 0.0) {
          vec2 wd = vec2(0.8, 0.6);
          float lee = smoothstep(-0.05, 0.25, dot(baseN.xz, wd)) * snowMask * uCornice;
          float cr = vTerr.y + (mid - 0.5) * 0.3 + (streak - 0.5) * 0.15;
          float lip = smoothstep(0.5, 0.75, cr) * lee;
          float under = smoothstep(0.22, 0.42, cr) * (1.0 - smoothstep(0.45, 0.6, cr)) * lee * smoothstep(0.1, 0.3, slope);
          N = normalize(N + vec3(-wd.x * 0.4, 0.5, -wd.y * 0.4) * lip + vec3(wd.x * 0.5, -0.9, wd.y * 0.5) * under);
        }
        albedo = mix(albedo, iceCol, iceMask);
        albedo = mix(albedo, snowCol, snowMask);

        // Sun with the marched terrain shadow and drifting cloud shadows
        float shadow = vTerr.x * (1.0 - 0.9 * blockSh);
        float ndl = dot(N, uSunDir);
        float wrapS = 0.25 * snowMask;
        float diff = clamp((ndl + wrapS) / (1.0 + wrapS), 0.0, 1.0);

        float skyVis = (0.5 + 0.5 * smoothstep(-3.0, 45.0, hA)) * (0.55 + 0.45 * detailAO) * hollowayAO * (1.0 - (bakedS ? 0.12 : 0.35) * couloir * (1.0 - 0.5 * snowMask));
        // Gullies see less sky, ribs a little more
        if (bakedS) skyVis *= (1.0 - 0.3 * gully * (1.0 - 0.5 * snowMask)) * (1.0 + 0.08 * rib);
        vec3 skyIrr = mix(uSkyHorizon * 0.5 + uCloudDark * 0.2, uSkyZenith * 1.6 + uSkyHorizon * 0.22, N.y * 0.5 + 0.5) * uSkyAmb;
        // The sky is brighter toward the sun's azimuth, so shaded faces keep their form
        vec2 sunAz = normalize(uSunDir.xz + 1e-4);
        skyIrr *= 0.78 + 0.5 * clamp(dot(N.xz, sunAz) * 0.5 + 0.5, 0.0, 1.0) * (1.0 - 0.4 * max(N.y, 0.0));
        vec3 bounce = uSunCol * uBounceCol * (0.6 - 0.4 * N.y + 0.7 * uStrata);

        float wetC = uWet * cliff * (1.0 - snowMask);
        float rough = mix(mix(0.8, 0.55, wetC), 0.55, snowMask);
        float grassTerm = bakedS ? flatG * grassCov * (1.0 - snowMask) * (1.0 - talus) : 0.0;
        rough = mix(rough, 0.95, grassTerm);
        rough = mix(rough, 0.22, iceMask * (1.0 - snowMask));
        vec3 H = normalize(V + uSunDir);
        float ndh = max(dot(N, H), 0.0);
        float a2 = rough * rough * rough * rough;
        float dd = ndh * ndh * (a2 - 1.0) + 1.0;
        float F = 0.04 + 0.96 * pow(1.0 - max(dot(V, H), 0.0), 5.0);
        float spec = min(a2 / (3.14159 * dd * dd) * F * 0.25 * diff, 6.0);
        float fresV = 0.04 + 0.96 * pow(1.0 - max(dot(N, V), 0.0), 5.0);

        vec3 col = albedo * (uSunCol * diff * shadow + skyIrr * skyVis + bounce) + uSunCol * spec * shadow;
        col += hazeColor(reflect(rd, N)) * fresV * (0.02 + 0.06 * snowMask + 0.12 * wetC + 0.2 * iceMask) * skyVis;

        // Wet dark bank along the river (open water only)
        if (uFloorMode < 0.5 && uRiverAmt > 0.05) {
          float wetBand = (1.0 - smoothstep(-12.0, -11.86 + 0.1 * mid, vWorldPos.y)) * (1.0 - uSnowCover);
          col = mix(col, col * 0.5, wetBand * 0.7);
          if (vWorldPos.y < -12.0) col *= exp(-(-12.0 - vWorldPos.y) * vec3(0.85, 0.38, 0.24));
        }

        // Portal light on the walls when a portal opens ahead
        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          float pLit = max(dot(N, toP / max(pDist, 0.001)), 0.0);
          float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0011);
          col += albedo * uAccent * 2.8 * pLit * pAtten * uPortalOpen;
        }

        vec4 mist = valleyMist(cameraPosition, rd, tHit, uTime, uTravelZ);
        col = col * mist.a + mist.rgb;

        col = mix(col, hazeColor(rd), aerialFog(vWorldPos));

        // The far edge of the tile fades out over the giant ranges rather than ending on a hard silhouette
        // Baked styles fade on forward distance: their side ridges sit far out in 3D but well inside the tile
        float edgeFade = 1.0 - (uTerr.x > 0.5 ? smoothstep(520.0, 620.0, -vWorldPos.z) : smoothstep(470.0, 600.0, tHit));
        if (edgeFade < 0.003) discard;
        gl_FragColor = vec4(col, edgeFade);
      }
    `,
  });
  const terrMesh = new Mesh(terrGeo, terrMat);

  // Fine near mesh snapped to a world grid; heights from the true heightfield, morphing toward the coarse triangles
  // near its edge
  const NEAR_CELL = LOW_END ? 1.2 : 0.75;
  const nearGeo = new PlaneGeometry(120, 132, Math.round(120 / NEAR_CELL), Math.round(132 / NEAR_CELL));
  nearGeo.rotateX(-Math.PI / 2);
  nearFirst(nearGeo);
  const nearMat = new ShaderMaterial({
    transparent: true,
    defines: { NEAR_PATCH: 1 },
    uniforms: terrMat.uniforms,
    vertexShader: /* glsl */ `
      ${TERRAIN_VERT_GLSL}
      ${NEAR_GLSL}
      const float COARSE_CELL_Z = 660.0 / 190.0;
      float coarseX(float ix) {
        float u = ix / 240.0 * 2.0 - 1.0;
        return sign(u) * (abs(u) * 0.55 + u * u * 0.45) * 470.0;
      }
      float coarseIx(float x) {
        float v = abs(x) / 470.0;
        float u = (-0.55 + sqrt(0.3025 + 1.8 * v)) / 0.9;
        return (sign(x) * u + 1.0) * 0.5 * 240.0;
      }
      void main() {
        float zFracF = mod(uTravelZ, ${NEAR_CELL.toFixed(2)});
        float xSnap = floor(cameraPosition.x / ${NEAR_CELL.toFixed(2)}) * ${NEAR_CELL.toFixed(2)};
        vec3 p = position;
        p.x += xSnap;
        p.z += zFracF - 45.0;
        float morph = 1.0 - smoothstep(0.0, 18.0, nearInside(p.xz));

        // Corners and weights of the coarse triangle under p (same grid, snapping and diagonal as its PlaneGeometry)
        float zFrac = mod(uTravelZ, COARSE_CELL_Z);
        float kf = (p.z - (-630.0 + zFrac)) / COARSE_CELL_Z;
        float iy = floor(kf);
        float t = kf - iy;
        float ix = floor(coarseIx(p.x));
        float x0 = coarseX(ix), x1 = coarseX(ix + 1.0);
        float s = clamp((p.x - x0) / max(x1 - x0, 1e-3), 0.0, 1.0);
        float z0 = -630.0 + iy * COARSE_CELL_Z + zFrac, z1 = z0 + COARSE_CELL_Z;
        bool lower = s + t <= 1.0;
        vec3 w = lower ? vec3(1.0 - s - t, t, s) : vec3(s + t - 1.0, 1.0 - s, 1.0 - t);

        // Sample 0 is the true surface; toward the edge it blends into the coarse triangle's interpolated outputs
        float h = 0.0, shadow = 0.0, crest = 0.0;
        vec3 baseN = vec3(0.0);
        for (int i = 0; i < 4; i++) {
          if (i > 0 && morph <= 0.001) break;
          vec2 xz = i == 0 ? p.xz : (i == 1 ? (lower ? vec2(x0, z0) : vec2(x1, z1)) : (i == 2 ? vec2(x0, z1) : vec2(x1, z0)));
          float eps = i == 0 ? 0.5 : 0.85 + max(-xz.y, 0.0) * 0.002;
          float wi = i == 0 ? 1.0 - morph : morph * (i == 1 ? w.x : (i == 2 ? w.y : w.z));
          if (i == 0 && morph <= 0.001) wi = 1.0;
          vec3 n;
          float sh, cr;
          h += surfaceAt(xz, eps, i == 0 ? ${LOW_END ? "0.0" : "1.0"} : 0.0, n, sh, cr) * wi;
          crest += cr * wi;
          baseN += n * wi;
          shadow += sh * wi;
        }
        p.y = h;
        vWuv = vec2(p.x, p.z - uTravelZ);
        vBaseN = baseN;
        vTerr = vec2(shadow * cloudShadow(p, vWuv), crest);
        vWorldPos = p;
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: terrMat.fragmentShader,
  });
  const nearMesh = new Mesh(nearGeo, nearMat);
  nearMesh.frustumCulled = false;
  // Drawn before the coarse tile so the far slopes it hides fail the depth test
  nearMesh.renderOrder = 0.99;
  scene.add(nearMesh);
  terrMesh.renderOrder = 1;
  scene.add(terrMesh);

  // 2b. Flat water plane at y = -12 over the carved riverbed, with a planar reflection; frozen over in winter
  const RIVER_Y = -12.0;
  const rtRefl = new WebGLRenderTarget(256, 160, { type: HalfFloatType });
  // Fine enough to carry the valley's cast shadows per vertex
  const RIVER_SEG_X = LOW_END ? 80 : 160, RIVER_SEG_Z = LOW_END ? 55 : 110;
  const riverGeo = new PlaneGeometry(940, 660, RIVER_SEG_X, RIVER_SEG_Z);
  riverGeo.rotateX(-Math.PI / 2);
  const riverMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    uniforms: {
      ...U,
      uCanyonWidth: terrMat.uniforms.uCanyonWidth,
      uRiverAmt: terrMat.uniforms.uRiverAmt,
      uSkyAmb: terrMat.uniforms.uSkyAmb,
      uWaterShallow: { value: new Color(0.025, 0.088, 0.105) },
      uWaterDeep: { value: new Color(0.006, 0.024, 0.042) },
      uFrozen: { value: 0 },
      uRiverNormal: { value: riverNormalMap },
      uReflMap: { value: rtRefl.texture },
      uReflVP: { value: new Matrix4() },
      uHasRefl: { value: 0.0 },
      uPeakHeight: terrMat.uniforms.uPeakHeight,
      uFloorMode: terrMat.uniforms.uFloorMode,
      uTerrace: terrMat.uniforms.uTerrace,
      uPlateau: terrMat.uniforms.uPlateau,
      uRockFine: terrMat.uniforms.uRockFine,
    },
    vertexShader: /* glsl */ `
      uniform float uTravelZ;
      uniform vec3 uSunDir;
      uniform float uPeakHeight;
      uniform float uCanyonWidth;
      uniform float uRiverAmt;
      uniform float uFloorMode;
      uniform float uTime;
      uniform float uCloudCover;
      varying vec3 vWorldPos;
      varying float vSunVis;
      ${NOISE_GLSL}
      ${MOUNTAIN_HEIGHT_GLSL}
      void main() {
        const float cellZ = 660.0 / ${RIVER_SEG_Z.toFixed(1)};
        vec3 p = position;
        p.z += mod(uTravelZ, cellZ) - 300.0;
        p.y = ${RIVER_Y.toFixed(2)};
        // Shadow of the valley walls on the water: march toward the sun over the heightfield
        vec2 wuv = vec2(p.x, p.z - uTravelZ);
        float hl = max(length(uSunDir.xz), 1e-3);
        vec2 sunH = uSunDir.xz / hl;
        float tanSun = uSunDir.y / hl;
        float vis = 1.0, t = 6.0;
        // Only near the channel, where the water can show
        float rDx = abs(wuv.x - corridorCenter(wuv.y)) / max(uCanyonWidth, 0.5);
        int steps = rDx < riverHalfW(wuv, uRiverAmt) * 1.6 + 12.0 ? ${LOW_END ? 5 : 8} : 0;
        for (int k = 0; k < ${LOW_END ? 5 : 8}; k++) {
          if (k >= steps) break;
          float hk = evalPeakHeight(wuv + sunH * t, uPeakHeight, uCanyonWidth, uRiverAmt, uFloorMode, 0.0);
          vis = min(vis, smoothstep(-0.03, 0.08, (${RIVER_Y.toFixed(2)} + 0.6 + tanSun * t - hk) / t));
          t *= uTerr.x > 0.5 ? ${LOW_END ? "2.9" : "1.95"} : 1.7;
        }
        float cl = 1.0;
        if (uCloudCover > 0.06) {
          float tC = (190.0 - p.y) / max(uSunDir.y, 0.18);
          vec2 cUv = (wuv + uSunDir.xz * min(tC, 650.0)) * 0.0052 + vec2(uTime * 0.016, 0.0);
          cl = 1.0 - smoothstep(1.0 - uCloudCover * 1.08, 1.0 - uCloudCover * 1.08 + 0.34, smoothstep(0.28, 0.74, fbm2(cUv + vec2(3.1, -1.9)))) * 0.76;
        }
        vSunVis = vis * cl;
        vec4 wp = modelMatrix * vec4(p, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uSunDir;
      uniform vec3 uSunCol;
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform vec3 uCloudDark;
      uniform float uCloudCover;
      uniform float uValleyMist;
      uniform float uCanyonWidth;
      uniform float uRiverAmt;
      uniform float uSkyAmb;
      uniform vec3 uWaterShallow;
      uniform vec3 uWaterDeep;
      uniform float uFrozen;
      uniform sampler2D uRiverNormal;
      uniform sampler2D uReflMap;
      uniform mat4 uReflVP;
      uniform float uHasRefl;
      varying vec3 vWorldPos;
      varying float vSunVis;
      ${NOISE_GLSL}
      ${LOD_NOISE_GLSL}
      ${CORRIDOR_GLSL}
      ${AERIAL_GLSL}
      ${MIST_GLSL}

      void main() {
        vec2 wuv = vec2(vWorldPos.x, vWorldPos.z - uTravelZ);
        vec3 V = normalize(cameraPosition - vWorldPos);
        float dist = length(vWorldPos.xz - cameraPosition.xz);
        float fwW = max(length(fwidth(wuv)), 1e-4);

        // Analytic riverbed depth (the carved bed and islands of the heightfield)
        float rCenter = sin(wuv.y * 0.015) * 11.5 + cos(wuv.y * 0.032 + 1.2) * 4.2;
        float rDx = abs(wuv.x - rCenter) / max(uCanyonWidth, 0.5);
        float rW = (6.2 + vnoise2(wuv * 0.022) * 7.2) * max(uRiverAmt, 0.65);
        float rMask = 1.0 - smoothstep(rW * 0.72, rW * 1.48, rDx);
        float bedY = -11.8 - riverCarve(wuv, rDx, rW);
        if (rMask > 0.25) {
          vec2 islP = vec2((wuv.x - rCenter) * 0.045, wuv.y * 0.02) + vec2(4.7, 9.2);
          float islN = vnoise2(islP) * 0.8 + vnoise2(islP * 3.3) * 0.2;
          float islS = smoothstep(0.45, 0.95, islN);
          bedY += islS * smoothstep(0.28, 0.78, rMask) * 3.1;
        }
        float depth = max(${RIVER_Y.toFixed(2)} - bedY, 0.0);
        float bankCalm = smoothstep(0.0, 0.65, depth);

        // Three scales of flowing ripples; the broad swell persists into the distance
        vec2 uv0 = wuv * vec2(0.015, 0.008) + vec2(uTime * 0.008, uTime * 0.065);
        vec2 uv1 = wuv * vec2(0.052, 0.032) + vec2(uTime * 0.018, uTime * 0.145);
        vec2 uv2 = wuv * vec2(0.125, 0.090) + vec2(-uTime * 0.026, uTime * 0.24);
        vec3 rn0 = texture2D(uRiverNormal, uv0).xyz * 2.0 - 1.0;
        vec3 rn1 = texture2D(uRiverNormal, uv1).xyz * 2.0 - 1.0;
        vec3 rn2 = texture2D(uRiverNormal, uv2).xyz * 2.0 - 1.0;
        float fineFade = 1.0 - smoothstep(140.0, 380.0, dist);
        vec2 wSlope = rn0.xy * 0.19 + (rn1.xy * 0.58 + rn2.xy * 0.42) * 0.16 * (0.25 + 0.75 * fineFade);
        vec3 wN = normalize(vec3(-wSlope.x, 1.0, -wSlope.y));
        vec3 R = reflect(-V, wN);
        float ndvW = max(dot(wN, V), 0.0);
        float wFres = 0.02 + 0.98 * pow(1.0 - ndvW, 5.0);

        vec3 envRefl = mix(uSkyHorizon * 0.92, uSkyZenith * 1.25, clamp(R.y * 1.9, 0.0, 1.0));
        if (uHasRefl > 0.5) {
          vec4 rClip = uReflVP * vec4(vWorldPos.x, ${RIVER_Y.toFixed(2)}, vWorldPos.z, 1.0);
          if (rClip.w > 0.001) {
            vec2 rUv = (rClip.xy / rClip.w) * 0.5 + 0.5;
            float graze = 1.0 - ndvW;
            vec2 rDistort = vec2(wN.x * (0.048 + 0.042 * graze), wN.z * (0.055 + 0.11 * graze * graze)) * (0.20 + 0.80 * bankCalm) * (1.0 - uFrozen * 0.85);
            vec2 sUv = clamp(rUv + rDistort, vec2(0.003), vec2(0.997));
            vec3 rTex = texture2D(uReflMap, sUv).rgb;
            float edgeFade = smoothstep(0.0, 0.035, min(min(sUv.x, 1.0 - sUv.x), min(sUv.y, 1.0 - sUv.y)));
            envRefl = mix(envRefl, rTex, edgeFade * 0.98);
          }
        }

        // Refracted path through the water column -> Beer-Lambert opacity
        float sinT2 = (1.0 - ndvW * ndvW) / (1.333 * 1.333);
        float cosT = sqrt(max(1.0 - sinT2, 0.06));
        float pathLen = depth / cosT;
        float volScatter = 1.0 - exp(-pathLen * 0.92);
        float dNorm = clamp(depth / 2.2, 0.0, 1.0);
        vec3 skyIrr = (uSkyZenith * 1.6 + uSkyHorizon * 0.22) * uSkyAmb;
        vec3 bodyWater = mix(uWaterShallow, uWaterDeep, smoothstep(0.0, 0.78, dNorm)) * (skyIrr * 2.2 + uSunCol * 0.25 * vSunVis);

        float shadow = vSunVis;
        vec3 H = normalize(V + uSunDir);
        float wSpecSharp = pow(max(dot(wN, H), 0.0), 360.0) * 5.2;
        float wSpecBroad = pow(max(dot(wN, H), 0.0), 48.0) * 0.32;

        // Broken foam right where water meets the bank
        float foamFlow = fbm2(wuv * vec2(0.24, 0.09) + vec2(rn1.x * 0.6, uTime * 0.85));
        float foamFine = vnoise2(wuv * vec2(0.95, 0.40) + vec2(0.0, uTime * 2.0));
        float bankFoam = (1.0 - smoothstep(0.0, 0.38, depth)) * smoothstep(0.48, 0.82, foamFlow * 0.65 + foamFine * 0.35) * (1.0 - uFrozen);

        float bedTrans = (1.0 - wFres) * (1.0 - volScatter) * (1.0 - bankFoam * 0.42);
        float waterAlpha = clamp(1.0 - bedTrans, 0.015, 1.0);
        vec3 col = (bodyWater * (1.0 - wFres) * volScatter + envRefl * wFres) / waterAlpha
                 + uSunCol * (wSpecSharp + wSpecBroad) * (0.28 + 0.72 * shadow) * (1.0 - uFrozen);
        col = mix(col, mix(uSkyHorizon * 0.72, vec3(0.95, 0.97, 1.0), 0.62) * (0.6 + 0.4 * shadow), bankFoam * 0.42);

        if (uFrozen > 0.0) {
          // Ice shelves grow from the banks and close over the channel; open leads stay dark
          float iceN = vnoise2(wuv * vec2(0.03, 0.012)) * 0.75 + vnoise2(wuv * vec2(0.09, 0.05)) * 0.25;
          float iceE = iceN * 0.7 + (1.0 - bankCalm) * 0.55 + uFrozen * 0.45 - 0.2;
          float wE = fwidth(iceE) + 0.003;
          float ice = smoothstep(0.48 - wE, 0.48 + wE, iceE);
          float drift = vnoise2(wuv * vec2(0.16, 0.035) + 3.0) * 0.6 + vnoise2(wuv * vec2(0.7, 0.2)) * 0.4 * (1.0 - smoothstep(0.2, 0.5, fwW * 0.7));
          float snowOn = smoothstep(0.28, 0.5, drift + (1.0 - bankCalm) * 0.3);
          // Long sparse pressure fractures running down the channel
          float cr = 1.0 - abs(vnoise2(vec2(wuv.x * 0.09 + vnoise2(wuv * 0.02) * 2.0, wuv.y * 0.012) + 7.0) * 2.0 - 1.0);
          float crack = smoothstep(0.975, 0.995, cr) * (1.0 - smoothstep(0.15, 0.4, fwW * 0.09)) * (1.0 - snowOn) * step(0.5, vnoise2(wuv * 0.015 + 2.0));
          vec3 iceAlb = mix(vec3(0.3, 0.4, 0.46), vec3(0.84, 0.87, 0.91), snowOn) * (1.0 - crack * 0.6);
          vec3 iN = normalize(vec3(-wSlope.x * 0.08, 1.0, -wSlope.y * 0.08));
          float iFres = 0.03 + 0.97 * pow(1.0 - max(dot(iN, V), 0.0), 5.0);
          vec3 iceLit = iceAlb * (uSunCol * max(uSunDir.y, 0.0) * 1.2 * shadow + skyIrr * 1.1)
                      + envRefl * iFres * (1.0 - snowOn * 0.85)
                      + uSunCol * pow(max(dot(iN, H), 0.0), 220.0) * 2.5 * (1.0 - snowOn) * shadow;
          vec3 pre = col * waterAlpha;
          waterAlpha = mix(waterAlpha, 1.0, ice);
          col = mix(pre, iceLit, ice) / waterAlpha;
        }

        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          vec3 pDir = toP / max(pDist, 0.001);
          float pSpec = pow(max(dot(wN, normalize(pDir + V)), 0.0), 64.0);
          float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0011);
          col += uAccent * (0.55 + pSpec * 2.4) * pAtten * uPortalOpen;
        }

        vec3 rd = normalize(vWorldPos - cameraPosition);
        vec4 mist = valleyMist(cameraPosition, rd, length(vWorldPos - cameraPosition), uTime, uTravelZ);
        col = col * mist.a + mist.rgb;

        col = mix(col, hazeColor(rd), aerialFog(vWorldPos));
        gl_FragColor = vec4(col, waterAlpha);
      }
    `,
  });
  const riverMesh = new Mesh(riverGeo, riverMat);
  riverMesh.renderOrder = 2;
  scene.add(riverMesh);

  // Giant distant ranges: a heightfield of massive peaks far beyond the valley, several times taller than its walls.
  // It keeps its distance (moving with the camera) so it reads as the horizon, and its foot dissolves in haze.
  // Ridged relief of the range faces in metres, stretched down the fall line; octave i turns by r^i in xz
  const RANGE_DETAIL_GLSL = /* glsl */ `
    const float RD_F0 = 0.011;
    const float RD_A0 = 20.0;
    const mat2 RD_ROT = mat2(0.8, -0.6, 0.6, 0.8);
    vec3 rdCoord(vec3 p, mat2 m, float f, int i) {
      vec2 xz = m * p.xz * f;
      return vec3(xz.x, p.y * 0.15 * f, xz.y) + float(i) * 7.13;
    }
    // The two coarse octaves, which also displace the mesh so the crests are jagged
    float rangeDetailCoarse(vec3 p) {
      mat2 m = mat2(1.0);
      float d = 0.0, a = RD_A0, f = RD_F0;
      for (int i = 0; i < 2; i++) {
        float c = 3.0 * vnoise3(rdCoord(p, m, f, i)) - 1.5;
        d += a * (0.5 - sqrt(c * c + 0.01));
        a *= 0.55;
        f *= 2.13;
        m = RD_ROT * m;
      }
      return d;
    }
  `;
  const rangeGeo = new PlaneGeometry(2200, 420, LOW_END ? 220 : 360, LOW_END ? 60 : 90);
  rangeGeo.rotateX(-Math.PI / 2);
  const rangeMat = new ShaderMaterial({
    uniforms: {
      ...U,
      uRangeHeight: { value: 1.0 },
      uRangeScale: { value: 1.0 },
      uRangeTerrace: { value: 0 },
      uRangeLite: { value: 0 },
      uRangeSnow: { value: 0 },
      uRangeSnowSlope: { value: 0.45 },
      uRangeRock: { value: new Color(0.13, 0.13, 0.14) },
      uSkyAmb: terrMat.uniforms.uSkyAmb,
      uWet: terrMat.uniforms.uWet,
      // Baked styles draw the valley's own heightfield here, as its far level of detail
      uPeakHeight: terrMat.uniforms.uPeakHeight,
      uCanyonWidth: terrMat.uniforms.uCanyonWidth,
      uRiverAmt: terrMat.uniforms.uRiverAmt,
      uFloorMode: terrMat.uniforms.uFloorMode,
      uTerrace: terrMat.uniforms.uTerrace,
      uPlateau: terrMat.uniforms.uPlateau,
      uRockFine: terrMat.uniforms.uRockFine,
      uSnowCover: terrMat.uniforms.uSnowCover,
    },
    vertexShader: /* glsl */ `
      uniform float uTravelZ;
      uniform float uPeakHeight;
      uniform float uCanyonWidth;
      uniform float uRiverAmt;
      uniform float uFloorMode;
      uniform float uRangeHeight;
      uniform float uRangeScale;
      uniform float uRangeTerrace;
      uniform float uRangeLite;
      uniform vec3 uSunDir;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying float vH;
      varying vec2 vXZ;
      varying float vShadow;
      ${NOISE_GLSL}
      ${LOD_NOISE_GLSL}
      ${RANGE_DETAIL_GLSL}
      ${MOUNTAIN_HEIGHT_GLSL}
      float rangeH(vec2 q) {
        float h = 0.0, a = 1.0;
        // Baked styles: the eroded relief at four times the valley's scale, as broad massifs
        if (uTerr.x > 0.5) {
          vec4 tR = textureLod(uTerrTex, q * uRangeScale / (uTerr.y * 4.0) + vec2(0.37 + uTerr.w, 0.21), 0.0);
          float bandB = smoothstep(-210.0, -60.0, q.y) * smoothstep(210.0, 40.0, q.y);
          return (tR.r + tR.b / 256.0) * 1.3 * bandB * 330.0 * uRangeHeight - 60.0;
        }
        vec2 p = q * 0.003 * uRangeScale;
        mat2 r = mat2(0.8, -0.6, 0.6, 0.8);
        float wgt = 1.0;
        for (int i = 0; i < 5; i++) {
          // The first octave is a blunt massif (no cone tip); the ridged octaves above carve its arêtes
          float c = vnoise2(p) * 2.0 - 1.0;
          float n = i == 0 ? 1.0 - abs(c) * (0.45 + 0.55 * abs(c)) : (1.0 - abs(c)) * (1.0 - abs(c));
          n *= wgt;
          wgt = clamp(n * 1.5, 0.2, 1.0);
          h += n * a;
          a *= i == 0 ? 0.5 : 0.45;
          p = r * p * 2.1 + 3.7;
        }
        // Massif in the middle of the band, falling to the haze at its front and back edges
        float band = smoothstep(-210.0, -60.0, q.y) * smoothstep(210.0, 40.0, q.y);
        h *= band * 330.0 * uRangeHeight;
        if (uRangeTerrace > 0.0) {
          // Mesas: flat tops and stepped cliffs of horizontal beds
          float cap = 120.0 + 90.0 * vnoise2(q * 0.0025 + 2.0);
          float hc = min(h, cap + (h - cap) * 0.04);
          float u = hc / 32.0;
          float fl = floor(u);
          float fr = u - fl;
          h = mix(h, (fl + 0.35 * min(fr / 0.6, 1.0) + 0.65 * smoothstep(0.6, 0.8, fr)) * 32.0, uRangeTerrace);
        }
        return h - 60.0;
      }
      void main() {
        #ifdef LOD_TERRAIN
        {
          // Baked styles: the valley's heightfield from where the near tile fades out to the far plane, on a grid
          // snapped to the world so it holds still as the flight moves through it
          const vec2 CELL = vec2(2200.0 / ${LOW_END ? "220.0" : "360.0"}, 420.0 / ${LOW_END ? "60.0" : "90.0"});
          vec3 wp = vec3(position.x + floor(cameraPosition.x / CELL.x) * CELL.x, 0.0, cameraPosition.z - 720.0 + position.z + mod(uTravelZ, CELL.y));
          vec2 wuv = vec2(wp.x, wp.z - uTravelZ);
          float hl = max(length(uSunDir.xz), 1e-3);
          float tanSun = uSunDir.y / hl;
          float h = 0.0, hx = 0.0, hz = 0.0, sh = 1.0;
          float e = 6.0, t = 18.0;
          for (int k = 0; k < 7; k++) {
            if (k == 3 && uRangeLite > 0.5) break;
            vec2 o = k == 0 ? vec2(0.0) : (k == 1 ? vec2(e, 0.0) : (k == 2 ? vec2(0.0, e) : uSunDir.xz / hl * t));
            float hk = evalPeakHeight(wuv + o, uPeakHeight, uCanyonWidth, uRiverAmt, uFloorMode, 0.0);
            if (k == 0) h = hk;
            else if (k == 1) hx = hk;
            else if (k == 2) hz = hk;
            else {
              sh = min(sh, smoothstep(-0.03, 0.08, (h + tanSun * t - hk) / t));
              t *= 2.2;
            }
          }
          wp.y = h;
          vWorldPos = wp;
          vNormal = normalize(vec3(h - hx, e, h - hz));
          // In the range's height units (its foot at -60, full height 330 * uRangeHeight), so its snow line reads the same
          vH = (h + 11.8) * 1.6 - 60.0;
          vXZ = wuv;
          vShadow = sh;
          // Pushed a few metres back along the view ray: where it overlaps the near tile it stays behind it, no z-fighting
          gl_Position = projectionMatrix * viewMatrix * vec4(wp + normalize(wp - cameraPosition) * 3.0, 1.0);
          return;
        }
        #endif
        // Slow parallax: the range drifts a little with the flight, far less than the valley
        vec2 q = vec2(position.x + cameraPosition.x * 0.85 + uTravelZ * 0.03, position.z);
        float hl = max(length(uSunDir.xz), 1e-3);
        float tanSun = uSunDir.y / hl;
        // Taps 0-2 give height and normal; the rest march toward the sun for the shadows of neighbouring peaks
        float h = 0.0, hx = 0.0, hz = 0.0, sh = 1.0;
        float e = 6.0, t = 18.0;
        for (int k = 0; k < 7; k++) {
          if (k == 3 && uRangeLite > 0.5) break;
          vec2 o = k == 0 ? vec2(0.0) : (k == 1 ? vec2(e, 0.0) : (k == 2 ? vec2(0.0, e) : uSunDir.xz / hl * t));
          float hk = rangeH(q + o);
          if (k == 0) h = hk;
          else if (k == 1) hx = hk;
          else if (k == 2) hz = hk;
          else {
            sh = min(sh, smoothstep(-0.03, 0.08, (h + tanSun * t - hk) / t));
            t *= 2.0;
          }
        }
        vec3 n = normalize(vec3(h - hx, e, h - hz));
        float dAmp = smoothstep(-60.0, 10.0, h) * (1.0 - 0.8 * uRangeTerrace);
        vec3 wp = vec3(position.x + cameraPosition.x, h, cameraPosition.z - 820.0 + position.z) + n * rangeDetailCoarse(vec3(q.x, h, q.y)) * dAmp;
        vWorldPos = wp;
        vNormal = n;
        vH = h;
        vXZ = q;
        vShadow = sh;
        vec3 wpDraw = wp;
        if (uTerr.x > 0.5) {
          // Baked styles: the valley runs out to the far plane, so the range is drawn on a thin shell just inside it,
          // in the same directions (it looks just as large and far, and stays behind every slope of the valley)
          vec3 rel = wp - cameraPosition;
          float r = length(rel);
          wpDraw = cameraPosition + rel / r * (933.0 + 13.0 * clamp((r - 560.0) / 560.0, 0.0, 1.0));
        }
        gl_Position = projectionMatrix * viewMatrix * vec4(wpDraw, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uSunDir;
      uniform vec3 uSunCol;
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform vec3 uCloudDark;
      uniform float uSnowLine;
      uniform float uValleyMist;
      uniform float uRangeSnow;
      uniform float uRangeSnowSlope;
      uniform float uRangeTerrace;
      uniform float uRangeHeight;
      uniform vec3 uRangeRock;
      uniform float uRangeLite;
      uniform vec4 uTerr;
      uniform float uPeakHeight;
      uniform float uSnowCover;
      uniform float uSkyAmb;
      uniform float uWet;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying float vH;
      varying vec2 vXZ;
      varying float vShadow;
      ${NOISE_GLSL}
      ${LOD_NOISE_GLSL}
      ${AERIAL_GLSL}
      ${MIST_GLSL}
      ${RANGE_DETAIL_GLSL}
      vec3 tiltN(vec3 n, vec3 g) {
        return normalize(n - (g - n * dot(g, n)));
      }
      void main() {
        vec3 N0 = normalize(vNormal);
        vec3 P = vec3(vXZ.x, vH, vXZ.y);
        float fw = max(length(fwidth(vWorldPos)), 1e-3);
        float dAmp = smoothstep(-60.0, 10.0, vH) * (1.0 - 0.8 * uRangeTerrace);
        // Ridged relief from 90 m down to the pixel: sharp ribs and arêtes between rounded gullies
        vec3 gC = vec3(0.0), gF = vec3(0.0);
        float D = 0.0, Dw = 1e-3;
        float a = RD_A0, f = RD_F0;
        mat2 m = mat2(1.0);
        const int RD_OCT = ${LOW_END ? 4 : 6};
        int oct = uRangeLite > 0.5 ? 2 : RD_OCT;
        for (int i = 0; i < RD_OCT; i++) {
          if (i >= oct) break;
          float fade = 1.0 - smoothstep(0.1, 0.3, fw * f);
          if (fade <= 0.0) break;
          vec3 s = rdCoord(P, m, f, i);
          float n0 = vnoise3(s);
          vec3 dn = vec3(vnoise3(s + vec3(m[0].x, 0.0, m[0].y) * 0.2), vnoise3(s + vec3(0.0, 0.03, 0.0)), vnoise3(s + vec3(m[1].x, 0.0, m[1].y) * 0.2)) - n0;
          float c = 3.0 * n0 - 1.5;
          float sa = sqrt(c * c + 0.01);
          vec3 g = a * fade * (-3.0 * c / sa) * dn * (f / 0.2);
          if (i < 3) gC += g;
          else gF += g;
          D += a * fade * (1.0 - sa);
          Dw += a * fade;
          a *= 0.55;
          f *= 2.13;
          m = RD_ROT * m;
        }
        gC *= dAmp;
        gF *= dAmp;
        float Dn = D / Dw;
        vec3 Nr = tiltN(N0, (gC + gF) * 0.8);
        vec3 Nm = tiltN(N0, gC * 0.8);
        // Snow holds below a slope, more readily in gullies than on ribs, and only above the snow line
        float big = vnoise2(vXZ * 0.006 + 2.0);
        float hN = (vH + 60.0) / (330.0 * uRangeHeight);
        float snowAlt = clamp(smoothstep(0.2 + uSnowLine * 0.3, 0.35 + uSnowLine * 0.3, hN + (big - 0.5) * 0.18) + uRangeSnow, 0.0, 1.0);
        // Snow also catches on ledges along the beds
        float ledge = smoothstep(0.62, 0.8, vnoise2(vec2(vH * 0.08 + vnoise2(vXZ * 0.015) * 2.0, (vXZ.x + vXZ.y) * 0.012)));
        float stick = (1.0 - Nm.y) * 0.45 + (1.0 - Nr.y) * 0.55 - (0.45 - Dn) * 0.45 - ledge * 0.18 + (big - 0.5) * 0.12;
        float snow = snowAlt * smoothstep(uRangeSnowSlope + 0.03, uRangeSnowSlope - 0.03, stick);
        #ifdef LOD_TERRAIN
        {
          // The valley's own snow rules (line by height, held below ~37 degrees), so it matches the near tile it continues
          float relHL = clamp((vWorldPos.y + 11.8) / max(175.0 * uPeakHeight, 1.0), 0.0, 1.2);
          float sAlt = max(smoothstep(uSnowLine - 0.05, uSnowLine + 0.07, relHL + (big - 0.5) * 0.1), uSnowCover);
          float slL = 1.0 - mix(N0.y, Nr.y, 0.35);
          snow = sAlt * (1.0 - smoothstep(0.13, 0.27, slL + (big - 0.5) * 0.08 - (0.45 - Dn) * 0.1));
        }
        #endif
        vec3 N = normalize(mix(Nr, tiltN(N0, gC * 0.7 + gF * 0.15), snow));
        float steep = smoothstep(0.35, 0.65, 1.0 - Nm.y);
        // Rock: horizontal beds, mottling and runoff streaks down the faces, darker in the gullies
        float beds = vnoise2(vec2(vH * 0.045 + big * 4.0, 1.7)) * 0.6 + vnoise2(vec2(vH * 0.13 + big * 2.0, 5.3)) * 0.4;
        vec3 rock = uRangeRock * mix(vec3(1.06, 1.0, 0.92), vec3(0.95, 0.98, 1.05), vnoise2(vXZ * 0.007 + 8.0)) * (1.0 - 0.4 * uWet);
        rock *= (0.72 + 0.55 * beds) * (0.8 + 0.4 * vnoise3(P * vec3(0.025, 0.06, 0.025)));
        float sAA = 1.0 - smoothstep(0.1, 0.3, fw * 0.1);
        rock *= mix(1.0, 0.75 + 0.5 * vnoise3(P * vec3(0.1, 0.012, 0.1) + 4.0), sAA * steep);
        if (uRangeTerrace > 0.0) {
          float layer = floor((vH + 60.0) / 32.0);
          rock *= mix(vec3(1.0), mix(vec3(1.15, 0.85, 0.7), vec3(1.25, 1.2, 1.05), step(0.6, hash12(vec2(layer, 1.0)))), uRangeTerrace);
        }
        float cav = smoothstep(0.05, 0.65, Dn);
        // Steep snow is wind-packed ice, a little greyer and bluer
        vec3 snowCol = mix(vec3(0.87, 0.89, 0.92), vec3(0.74, 0.79, 0.85), steep * 0.6);
        vec3 albedo = mix(rock * mix(0.6, 1.0, cav), snowCol, snow);
        float occ = mix(mix(0.55, 1.0, cav), mix(0.8, 1.0, cav), snow);
        float ndl = max(dot(N, uSunDir), 0.0);
        vec3 amb = mix(uSkyHorizon * 0.5 + uCloudDark * 0.2, uSkyZenith * 1.6 + uSkyHorizon * 0.22, N.y * 0.5 + 0.5) * uSkyAmb;
        amb *= 0.78 + 0.5 * clamp(dot(N.xz, normalize(uSunDir.xz + 1e-4)) * 0.5 + 0.5, 0.0, 1.0) * (1.0 - 0.4 * max(N.y, 0.0));
        vec3 col = albedo * (amb * mix(vec3(1.0), vec3(0.9, 0.97, 1.12), snow) * occ + uSunCol * ndl * vShadow);
        vec3 rd = normalize(vWorldPos - cameraPosition);
        col = mix(col, hazeColor(rd), aerialFog(vWorldPos));
        vec4 mist = valleyMist(cameraPosition, rd, length(vWorldPos - cameraPosition), uTime, uTravelZ);
        col = col * mist.a + mist.rgb;
        gl_FragColor = vec4(col, 1.0);
        #ifdef LOD_TERRAIN
        // The valley's far edge fades into the range drawn behind it, well before the far plane
        gl_FragColor.a = 1.0 - smoothstep(820.0, 925.0, cameraPosition.z - vWorldPos.z);
        if (gl_FragColor.a < 0.003) discard;
        #endif
      }
    `,
  });
  const rangeMesh = new Mesh(rangeGeo, rangeMat);
  rangeMesh.frustumCulled = false;
  rangeMesh.renderOrder = 0.5;
  scene.add(rangeMesh);
  // Baked styles: the valley's far level of detail (same shaders, LOD_TERRAIN branch), between the near tile and the range
  const lodMat = new ShaderMaterial({
    uniforms: rangeMat.uniforms,
    defines: { LOD_TERRAIN: 1 },
    vertexShader: rangeMat.vertexShader,
    fragmentShader: rangeMat.fragmentShader,
    transparent: true,
  });
  const lodMesh = new Mesh(rangeGeo, lodMat);
  lodMesh.frustumCulled = false;
  lodMesh.renderOrder = 0.6;
  lodMesh.visible = false;
  scene.add(lodMesh);

  // 3. Wind-blown spindrift (snowy styles only)
  const snow = createStreakField({
    count: 180,
    rMin: 4.0,
    rMax: 30,
    yOffset: 2.0,
    yScale: 0.65,
    baseLength: 1.5,
    baseWidth: 0.22,
    goldRatio: 0.45,
    speedScale: 1.1,
  });
  snow.mesh.renderOrder = 3;
  scene.add(snow.mesh);

  // Valley mist as a marched volume: the same layer as valleyMist() (denser low, a drifting top), broken up by
  // drifting 3D noise into banks and wisps; drawn as a late layer that stops at the scene's depth
  const MIST_STEPS = LOW_END ? 10 : 20;
  const mistMat = new ShaderMaterial({
    uniforms: { ...U, ...depthLayerUniforms },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uSunDir;
      uniform vec3 uSunCol;
      uniform vec3 uSkyHorizon;
      uniform vec3 uSkyZenith;
      uniform vec3 uCloudDark;
      uniform float uValleyMist;
      uniform float uMistStart;
      uniform float uMistTail;
      varying vec3 vWorldPos;
      ${NOISE_GLSL}
      ${LOD_NOISE_GLSL}
      ${AERIAL_GLSL}
      ${sceneDistanceGLSL}
      void main() {
        vec3 rd = normalize(vWorldPos - cameraPosition);
        vec3 ro = cameraPosition;
        float amt = uValleyMist;
        float topMax = 12.5 * amt;
        float hTop = 1.2 + 2.2 * amt + uMistTail;
        float yLo = -12.0, yHi = -12.0 + topMax + 4.0 * hTop;
        // The stretch of the ray inside the layer, from the mist's start to the scene
        float t0 = uMistStart, t1 = min(sceneDistance(rd), 900.0);
        if (abs(rd.y) > 1e-4) {
          float ta = (yLo - ro.y) / rd.y, tb = (yHi - ro.y) / rd.y;
          t0 = max(t0, min(ta, tb));
          t1 = min(t1, max(ta, tb));
        } else if (ro.y > yHi || ro.y < yLo) {
          t1 = -1.0;
        }
        if (t1 <= t0) discard;
        float sunFwd = pow(max(dot(rd, uSunDir), 0.0), 4.0);
        vec3 shadeC = mix(uCloudDark * 0.85, uSkyHorizon * 0.62, 0.5);
        vec3 litC = mix(uSkyHorizon * 0.85, uSunCol * 0.42 + uSkyHorizon * 0.5, 0.3 + 0.6 * sunFwd);
        float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
        vec3 acc = vec3(0.0);
        float T = 1.0;
        float prevT = t0;
        for (int i = 0; i < ${MIST_STEPS}; i++) {
          // Denser steps near the camera, where the wisps are large on screen
          float u = (float(i) + jit) / float(${MIST_STEPS});
          float t = t0 + (t1 - t0) * u * u;
          float dt = t - prevT + (t1 - t0) * (2.0 * u + 1.0 / float(${MIST_STEPS})) / float(${MIST_STEPS}) * 0.5;
          prevT = t;
          vec3 p = ro + rd * t;
          float yA = p.y + 12.0;
          vec2 q = vec2(p.x, p.z - travelZOf());
          float bank = vnoise2(q * 0.0055 + vec2(uTime * 0.006, 3.1)) * 0.62 + vnoise2(q * 0.019 + vec2(uTime * 0.011, 7.7)) * 0.38;
          bank = smoothstep(0.22, 0.72, bank);
          float top = topMax * (0.35 + 0.65 * bank);
          float prof = yA <= top ? exp(-yA / 26.0) : exp(-top / 26.0) * exp(-(yA - top) / hTop);
          // Drifting billows: the layer gathers into banks and wisps rather than an even sheet
          vec3 w = vec3(q.x * 0.028 + uTime * 0.04, yA * 0.09 - uTime * 0.02, q.y * 0.028);
          float n = vnoise3(w) * 0.62 + vnoise3(w * 2.7 + 5.1) * 0.38;
          float wisp = smoothstep(0.28, 0.78, n + (bank - 0.5) * 0.3);
          float sigma = 0.01 * amt * (0.3 + 0.7 * bank) * prof * (0.2 + 1.9 * wisp);
          float a = 1.0 - exp(-sigma * dt);
          float lit = clamp(yA / max(top, 1.0), 0.0, 1.0);
          acc += T * a * mix(shadeC, litC, 0.2 + 0.7 * lit + 0.15 * (wisp - 0.5));
          T *= 1.0 - a;
          if (T < 0.02) break;
        }
        gl_FragColor = vec4(acc, 1.0 - T);
      }
    `.replace("travelZOf()", "uTravelZ"),
    side: BackSide,
    depthTest: false,
    depthWrite: false,
  });
  const mistMesh = new Mesh(new SphereGeometry(30, 16, 12), mistMat);
  mistMesh.frustumCulled = false;
  const mistScene = new Scene();
  mistScene.add(mistMesh);

  const reflCamera = new PerspectiveCamera(55, 1, 0.1, 1400);
  const reflFwd = new Vector3();
  const reflUp = new Vector3();
  const reflTarget = new Vector3();
  const prevClearCol = new Color();
  const tmpCol = new Color();

  const world = {
    name: "peaks",
    label: "Mountain Peaks",
    assetsReady,
    scene,
    // Set per variation: only looks with valley mist have the late mist layer
    lateScene: mistScene,
    skyMesh: sky,
    setFloorMode(mode) {
      terrMat.uniforms.uFloorMode.value = mode;
      riverMesh.visible = mode === 0 && terrMat.uniforms.uRiverAmt.value > 0.05;
    },
    applyVariation({ palette, dist, seed }) {
      const rnd = seed != null;
      const styleIdx = (dist.style ?? Math.floor(Math.random() * STYLES.length)) % STYLES.length;
      const S = STYLES[styleIdx];
      const sunDir = new Vector3(...S.sunDir);
      let sunY = (S.sunY[0] + S.sunY[1]) * 0.5;
      if (rnd) {
        if (Math.random() < 0.5) sunDir.x = -sunDir.x;
        sunDir.x += (Math.random() - 0.5) * 0.30;
        sunY = S.sunY[0] + Math.random() * (S.sunY[1] - S.sunY[0]);
      }
      const hl = Math.hypot(sunDir.x, sunDir.z);
      const c = Math.sqrt(1 - sunY * sunY);
      sunDir.set((sunDir.x / hl) * c, sunY, (sunDir.z / hl) * c);
      // The lower the sun, the longer its path through the air: warmer and dimmer light
      const low = Math.max(0, Math.min(1, (0.22 - sunY) / 0.16));
      const sunCol = new Color(...S.sunCol).multiply(tmpCol.setRGB(1.0, 1.0 - 0.14 * low, 1.0 - 0.3 * low));

      U.uAccent.value.copy(palette.accent);
      U.uSunDir.value.copy(sunDir);
      U.uSunCol.value.copy(sunCol);
      U.uSkyZenith.value.setRGB(...S.skyZenith);
      U.uSkyHorizon.value.setRGB(...S.skyHorizon);
      U.uCloudDark.value.setRGB(...S.cloudDark);
      const cloudCover = Math.max(0.1, Math.min(0.84, S.cloudCover + (rnd ? (Math.random() - 0.5) * 0.3 : 0.0)));
      U.uCloudCover.value = cloudCover;
      skyMat.uniforms.uStarVis.value = 0.0;

      const peakHeight = S.peakHeight * (rnd ? 0.82 + Math.random() * 0.36 : 1.0);
      const canyonWidth = (dist.canyonWidth ?? 1.0) * (rnd ? 0.78 + Math.random() * 0.48 : 1.0);
      // Valley floors that suit the style: 0 = river, 1 = dry wash, 2 = path, 3 = holloway
      const floorMode = rnd ? S.floors[Math.floor(Math.random() * S.floors.length)] : S.floors[0];
      const riverAmt = (floorMode === 0 || floorMode === 2) ? (rnd ? 0.65 + Math.random() * 0.80 : (dist.riverAmt ?? 1.0)) : 1.0;

      const T = terrMat.uniforms;
      T.uPeakHeight.value = peakHeight;
      T.uCanyonWidth.value = canyonWidth;
      T.uRiverAmt.value = riverAmt;
      T.uFloorMode.value = floorMode;
      T.uGrassCol.value.setRGB(...S.grass);
      T.uGrassCol2.value.setRGB(...S.grass2);
      T.uRockDark.value.setRGB(...S.rockDark);
      T.uRockLight.value.setRGB(...S.rockLight);
      T.uScreeCol.value.setRGB(...S.scree);
      T.uVegLine.value = S.vegLine;
      T.uSnowCover.value = S.snowCover;
      T.uSnowSlope.value = S.snowSlope;
      T.uWet.value = S.wet;
      T.uStrata.value = S.strata;
      T.uTerrace.value = S.terrace;
      T.uPlateau.value = S.plateau;
      T.uRockFine.value = S.rockFine;
      T.uRelief.value = S.relief;
      T.uIceAmt.value = S.ice;
      T.uSkyAmb.value = S.skyAmb;
      T.uTurfSlope.value = S.turfSlope;
      T.uJoint.value = S.joint;
      T.uCornice.value = S.cornice ?? 0;
      T.uMacro.value = S.macro ?? 0;
      T.uLedges.value = S.ledges ?? 0;
      T.uBounceCol.value.setRGB(...S.bounce);
      U.uHaze.value = S.haze;
      U.uTerr.value.set(S.baked ? 1 : 0, 800, 150, S.baked && rnd ? Math.random() : 0);
      lodMesh.visible = !!S.baked;
      U.uHazeH.value = S.hazeH ?? 90;
      U.uHazeFloor.value = S.hazeFloor ?? 0.12;
      U.uMistStart.value = S.mistStart ?? 0;
      U.uMistTail.value = S.mistTail ?? 0;
      rangeMat.uniforms.uRangeHeight.value = S.rangeHeight * (rnd ? 0.8 + Math.random() * 0.4 : 1.0);
      rangeMat.uniforms.uRangeScale.value = S.rangeScale ?? 1.0;
      rangeMat.uniforms.uRangeTerrace.value = S.rangeTerrace;
      rangeMat.uniforms.uRangeSnow.value = S.rangeSnow;
      rangeMat.uniforms.uRangeSnowSlope.value = S.rangeSnowSlope;
      rangeMat.uniforms.uRangeRock.value.setRGB(...S.rangeRock);
      U.uSnowLine.value = S.snowLine + (rnd ? (Math.random() - 0.5) * 0.16 : 0.0);
      U.uValleyMist.value = S.mist * (rnd ? 0.7 + Math.random() * 0.6 : 1.0);
      const mistVol = U.uValleyMist.value > 0.02;
      U.uMistVol.value = mistVol ? 1 : 0;
      world.lateScene = mistVol ? mistScene : null;
      T.uTreeAmt.value = S.treeAmt * (rnd ? 0.6 + Math.random() * 0.8 : 1.0);

      riverMesh.visible = floorMode === 0 && riverAmt > 0.05;
      riverMat.uniforms.uWaterShallow.value.setRGB(...S.waterShallow);
      riverMat.uniforms.uWaterDeep.value.setRGB(...S.waterDeep);
      riverMat.uniforms.uFrozen.value = S.frozen;

      snow.mesh.visible = S.flakes;
      snow.material.uniforms.uWarmColor.value.copy(sunCol).multiplyScalar(0.07);
      snow.material.uniforms.uCoolColor.value.setRGB(...S.skyHorizon).multiplyScalar(0.18);
    },
    update(ctx) {
      mistMesh.position.copy(ctx.camPos);
      sky.position.copy(ctx.camPos);
      U.uTime.value = ctx.time;
      U.uTravelZ.value = ctx.travelZ;
      U.uPortalPos.value.copy(ctx.portalPos);
      U.uPortalOpen.value = ctx.portalOpen;

      snow.material.uniforms.uTime.value = ctx.time;
      snow.material.uniforms.uTravelZ.value = ctx.travelZ;
      snow.material.uniforms.uBoost.value = ctx.boost;
      snow.material.uniforms.uPortalPos.value.copy(ctx.portalPos);
      snow.material.uniforms.uPortalOpen.value = ctx.portalOpen;

      // Planar reflection of the valley and sky across the water plane y = RIVER_Y
      if (riverMesh.visible && ctx.renderer && ctx.camera) {
        const renderer = ctx.renderer;
        const cam = ctx.camera;
        const rw = Math.max(180, Math.round(renderer.domElement.width * 0.26));
        const rh = Math.max(112, Math.round(renderer.domElement.height * 0.26));
        if (rtRefl.width !== rw || rtRefl.height !== rh) rtRefl.setSize(rw, rh);

        reflCamera.fov = cam.fov;
        reflCamera.aspect = cam.aspect;
        reflCamera.near = cam.near;
        reflCamera.far = cam.far;
        reflCamera.updateProjectionMatrix();

        reflFwd.set(0, 0, -1).applyQuaternion(cam.quaternion);
        reflUp.set(0, 1, 0).applyQuaternion(cam.quaternion);
        reflCamera.position.set(cam.position.x, 2.0 * RIVER_Y - cam.position.y, cam.position.z);
        reflFwd.y = -reflFwd.y;
        reflUp.set(-reflUp.x, reflUp.y, -reflUp.z);
        reflCamera.up.copy(reflUp);
        reflTarget.copy(reflCamera.position).add(reflFwd);
        reflCamera.lookAt(reflTarget);
        reflCamera.updateMatrixWorld(true);
        riverMat.uniforms.uReflVP.value.multiplyMatrices(reflCamera.projectionMatrix, reflCamera.matrixWorldInverse);

        const prevTarget = renderer.getRenderTarget();
        renderer.getClearColor(prevClearCol);
        const prevClearAlpha = renderer.getClearAlpha();

        // The half-res sky composite samples the main view, so the mirrored view raymarches its own sky
        const skyComposite = sky.material;
        sky.material = skyMat;
        sky.position.copy(reflCamera.position);
        const snowVis = snow.mesh.visible;
        snow.mesh.visible = false;
        riverMesh.visible = false;
        terrMat.side = DoubleSide;
        // The coarse mesh alone is enough for the low-res mirror
        nearMesh.visible = false;
        terrMat.uniforms.uClipBelow.value = 1.0;
        skyMat.uniforms.uSkyLite.value = 1.0;
        rangeMat.uniforms.uRangeLite.value = 1.0;
        if (ctx.portalSystem) {
          ctx.portalSystem.setReflPass(true, null, rw, rh, RIVER_Y - 0.35);
        }

        renderer.setRenderTarget(rtRefl);
        renderer.setClearColor(0x000000, 1);
        renderer.clear(true, true, false);
        // No late layer in the mirror: the surfaces draw the mist themselves there
        const mistVolWas = U.uMistVol.value;
        U.uMistVol.value = 0;
        renderer.render(scene, reflCamera);
        U.uMistVol.value = mistVolWas;

        renderer.setRenderTarget(prevTarget);
        renderer.setClearColor(prevClearCol, prevClearAlpha);
        sky.material = skyComposite;
        sky.position.copy(ctx.camPos);
        snow.mesh.visible = snowVis;
        riverMesh.visible = true;
        terrMat.side = 0;
        nearMesh.visible = true;
        terrMat.uniforms.uClipBelow.value = 0.0;
        skyMat.uniforms.uSkyLite.value = 0.0;
        rangeMat.uniforms.uRangeLite.value = 0.0;
        if (ctx.portalSystem) ctx.portalSystem.setReflPass(false);
        riverMat.uniforms.uHasRefl.value = 1.0;
      } else {
        riverMat.uniforms.uHasRefl.value = 0.0;
      }
    },
  };
  return world;
}

// ---------------------------------------------------------------------------
