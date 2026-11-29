import {
  Scene,
  Mesh,
  ShaderMaterial,
  SphereGeometry,
  PlaneGeometry,
  BoxGeometry,
  BufferAttribute,
  InstancedMesh,
  InstancedBufferAttribute,
  WebGLRenderTarget,
  DepthTexture,
  NearestFilter,
  OrthographicCamera,
  Matrix4,
  DynamicDrawUsage,
  Vector2,
  Vector3,
  Vector4,
  Color,
  BackSide,
} from "three";

// WORLD 7: DESERT DUNES. Three erg styles (Namib red, Sahara erg, White Sands) and optional half-buried megaliths.
// ---------------------------------------------------------------------------
const LOW_END = (() => {
  try {
    const q = new URLSearchParams(location.search).get("quality");
    if (q === "low" || q === "medium") return true;
    if (q === "high" || q === "capture" || new URLSearchParams(location.search).has("capture")) return false;
    return /Android|iPhone|iPad|iPod|Mobi/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
  } catch (e) {
    return false;
  }
})();

const FLOOR_Y = -13.0;
const SH_STEPS = LOW_END ? 8 : 16;
const SH_REFINE = LOW_END ? 2 : 4;
const OB_MAX = 8;
// Monolith field: wraps through PY_SPAN, fading out over PY_FADE0..1 before it wraps
const PY_MAX = 44;
const PY_SPAN = 960;
const PY_FADE0 = 540;
const PY_FADE1 = 820;
const PY_K = 1000;
const PY_RES = LOW_END ? 1024 : 2048;
// Sun map coverage around the camera
const SM_HALFX = 210;
const SM_FAR = 520;
const SMN_HALFX = 70;
const SMN_FAR = 150;
// Terrain fades into the sky's flat far floor over this distance range
const FAR0 = 640;
const FAR1 = 880;

// Per style: dune shape, light and colour. Sun angles in degrees (azimuth 0 = straight ahead, + = right).
// Wind azimuths use the sun convention: windAz is where the sand blows to, so slip faces face that way.
const STYLES = [
  {
    name: "Namib red",
    period: 210, amp: 46, ampVar: 0.62, base: 0.82, warp: 0.38, warpFreq: 1 / 420, ampFreq: 1 / 170, skew: 0.28,
    corridor: 40, corridorAmp: 0.15, macro: 16, linear: 1, qw: 1.0, pw: 1.45, pl: 1.45, leeTan: 0.65,
    windAz: 90, windJitter: 16, sec: [70, 8, 0.6, 1], secAngle: 68, ripAngle: 38, ripScale: 1.0, ripAmt: 0.85,
    el: [11, 21], az: [40, 85], sunRel: null, maxAz: 110, sunCol: [3.3, 2.45, 1.62],
    zenith: [0.015, 0.06, 0.55], pale: [0.2, 0.36, 0.85], paleAmt: [0.42, 0.1], horizon: [0.52, 0.56, 0.66], amb: [0.12, 0.155, 0.42], sand: [0.6, 0.125, 0.028], pan: [0.56, 0.42, 0.3], panAmt: 0.2,
    fog: [0.00025, 0.00045], mie: 0.5, mieG: 0.76, skyK: 14, mount: 0.35, blow: [0.0, 0.08], plume: [0.1, 0.5], sparkle: 0.6,
    stone: [[0.2, 0.09, 0.05], [0.4, 0.2, 0.11]],
  },
  {
    name: "Sahara erg",
    period: 120, amp: 15, ampVar: 0.85, base: 0.94, warp: 0.65, warpFreq: 1 / 250, ampFreq: 1 / 60, skew: 0.0,
    corridor: 18, corridorAmp: 0.42, macro: 12, linear: 0, qw: 1.7, pw: 1.15, pl: 1.12, leeTan: 0.62,
    windAz: 180, windJitter: 55, sec: [44, 4, 0.9, 0], secAngle: 35, ripAngle: 0, ripScale: 1.0, ripAmt: 1.0,
    el: [13, 34], az: null, sunRel: [15, 75], maxAz: 85, sunCol: [3.2, 2.7, 2.05],
    zenith: [0.03, 0.09, 0.5], pale: [0.21, 0.4, 0.95], paleAmt: [0.45, 0.4], horizon: [0.68, 0.6, 0.5], amb: [0.12, 0.18, 0.42], sand: [0.78, 0.48, 0.2], pan: [0.62, 0.45, 0.27], panAmt: 0.25,
    fog: [0.0004, 0.0013], mie: 0.75, mieG: 0.72, skyK: 8, mount: 0.0, blow: [0.35, 1.0], plume: [0.4, 1.1], sparkle: 0.8,
    stone: [[0.26, 0.17, 0.11], [0.46, 0.33, 0.22]],
  },
  {
    name: "White Sands",
    period: 90, amp: 11, ampVar: 0.8, base: 0.82, warp: 0.55, warpFreq: 1 / 190, ampFreq: 1 / 45, skew: 0.0,
    corridor: 16, corridorAmp: 0.75, macro: 3.5, linear: 0, qw: 1.7, pw: 1.15, pl: 1.1, leeTan: 0.66,
    windAz: 172, windJitter: 50, sec: [30, 2.4, 0.9, 0], secAngle: 25, ripAngle: 0, ripScale: 0.9, ripAmt: 2.0,
    el: [15, 28], az: null, sunRel: [20, 110], maxAz: 72, sunCol: [3.2, 3.0, 2.7],
    zenith: [0.01, 0.05, 0.6], pale: [0.12, 0.3, 0.95], paleAmt: [0.3, 0.1], horizon: [0.42, 0.55, 0.8], amb: [0.2, 0.27, 0.52], sand: [0.92, 0.885, 0.82], pan: [0.74, 0.76, 0.78], panAmt: 0.6,
    fog: [0.0006, 0.0009], mie: 0.22, mieG: 0.8, skyK: 16, mount: 1.0, blow: [0.0, 0.2], plume: [0.1, 0.45], sparkle: 0.35,
    stone: [[0.42, 0.4, 0.37], [0.66, 0.63, 0.58]],
  },
];

// Heightfield shared by the terrain, the megaliths and the JS port below. gDune = (distance down the slip face, height above base, A, lee).
const DUNE_GLSL = /* glsl */ `
  uniform vec4 uD0;
  uniform vec4 uD1;
  uniform vec4 uD2;
  uniform vec4 uD3;
  uniform vec4 uD4;
  uniform vec2 uRidge;
  uniform vec2 uRidge2;
  uniform int uObCount;
  // Monolith feet (sand x, sand z, half width, half depth), sorted by z, for the drifts piled against them
  uniform vec4 uMound[${PY_MAX}];
  uniform int uMoundN;
  // Loop counts as uniforms: Windows' FXC cannot unroll them, so each heightfield call site compiles once
  uniform vec4 uLoop;
  vec4 gDune;
  // Main ridge only: (signed distance downwind of its brink, crest height above this point, A / style amplitude)
  vec3 gBrink;
  // Secondary ridge: (signed distance downwind of its brink, crest height above this point, its amplitude)
  vec3 gBrink2;


  // Dune cross-section: x through the dune (0..1, flat beyond), crest at c, q = (windward shape, windward power, lee power)
  float duneProfile(float x, float c, vec3 q) {
    if (x < c) return pow(max(1.0 - pow((c - x) / c, q.x), 0.0), q.y);
    // Slip face with a concave apron at the toe instead of a crease
    float l = pow(1.0 - min((x - c) / (1.0 - c), 1.0), q.z);
    float k = 0.22;
    return l < k ? l * l / k * (2.0 - l / k) : l;
  }

  // Sand heaped against each monolith: highest at the stone, falling off around it and trailing downwind.
  // A binary search on z finds the few stones that can reach this point.
  float moundH(vec2 w) {
    if (uMoundN == 0) return 0.0;
    int lo = 0, hi = uMoundN;
    for (int it = 0; it < 6; it++) {
      if (lo >= hi) break;
      int mid = (lo + hi) / 2;
      if (uMound[mid].y < w.y - 45.0) lo = mid + 1; else hi = mid;
    }
    float hgt = 0.0;
    for (int i = 0; i < 8; i++) {
      int j = lo + i;
      if (j >= uMoundN) break;
      vec4 m = uMound[j];
      if (m.y > w.y + 45.0) break;
      vec2 dv = w - m.xy;
      vec2 q = abs(dv) - m.zw;
      float db = length(max(q, 0.0));
      float sz = 2.0 * min(m.z, m.w);
      float H = clamp(0.8 + 0.32 * sz, 1.0, 3.0);
      float down = dot(dv, uRidge) / (length(dv) + 1e-3);
      float L = (1.5 + 0.2 * sz) * (1.0 + 1.1 * smoothstep(-0.2, 1.0, down)) * (0.75 + 0.5 * vnoise2(w * 0.21 + m.xy));
      hgt = max(hgt, H * exp(-pow(db / L, 1.25)));
    }
    return hgt;
  }

  float duneH(vec2 w, float wx) {
    vec2 tg = vec2(-uRidge.y, uRidge.x);
    float u = dot(w, uRidge);
    float v = dot(w, tg);
    float f = uD1.y;
    float m1 = vnoise2(vec2(v, u * 0.6) * f);
    float m2 = vnoise2(w * (f * 3.1) + vec2(5.2, 1.3));
    // Crest height varies along the ridge; taller parts lag upwind, so low horns lead (crescents)
    float an = vnoise2(vec2(v, u * 0.35) * uD1.z + 0.37);
    // Linear ridges: pointed peaks with arms instead of rounded humps
    an = mix(an, 1.0 - abs(2.0 * an - 1.0), uD2.w * 0.55);
    float phase = u / uD0.x + (m1 - 0.5) * uD1.x + (m2 - 0.5) * (uD1.x * 0.3) - (an - 0.5) * (1.0 - uD2.w) * 0.45;
    float cell = floor(phase);
    float s = phase - cell;
    // Lowered flight valley: wide, meandering and ragged, never a straight line
    float corr = smoothstep(uD2.x * 0.8, uD2.x * 3.2, abs(wx + (vnoise2(vec2(w.y * 0.0035, 7.1)) - 0.5) * uD2.x * 1.3) + (m2 - 0.5) * uD2.x * 1.2);
    float A = uD0.y * mix(1.0, an * 1.8, uD0.z) * mix(uD2.y, 1.0, corr);
    float x = s / uD0.w;
    float cT = 1.0 - clamp(uD3.z * A / (uD3.w * uD0.x * uD0.w), 0.08, 0.6);
    float c = mix(cT, 0.5 + uD1.w * (m1 - 0.5) * 2.0, uD2.w);
    float h1 = A * duneProfile(x, c, uD3.xyz);

    // Secondary transverse dunes riding over the main ones
    float ph2 = dot(w, uRidge2) / uD4.x + (m2 - 0.5) * uD4.z + (m1 - 0.5) * (uD4.z * 0.6);
    float cell2 = floor(ph2);
    float x2 = (ph2 - cell2) / 0.9;
    float an2 = vnoise2(vec2(dot(w, vec2(-uRidge2.y, uRidge2.x)) * ((2.2 - 1.1 * uD4.w) / uD4.x), cell2 * 5.13 + 0.71));
    float rel = h1 / max(A, 1.0);
    float k = mix(1.0, smoothstep(0.04, 0.3, rel) * (1.0 - smoothstep(0.38, 0.62, rel)), uD4.w);
    float A2 = uD4.y * smoothstep(0.25, 0.75, an2) * k * mix(uD2.y, 1.0, corr);
    float c2 = 1.0 - clamp(uD3.z * A2 / (uD3.w * uD4.x * 0.9), 0.1, 0.6);
    float h2 = A2 * duneProfile(x2, c2, vec3(mix(vec2(2.0, 1.3), vec2(1.25, 1.15), uD4.w), uD3.z));

    float macro = ((vnoise2(w * 0.0023 + 3.7) - 0.5) + (m2 - 0.5) * 0.3) * uD2.z * mix(0.15, 1.0, corr);
    float lee = max(x > c ? 1.0 : 0.0, (x2 > c2 && A2 > 0.4) ? 1.0 : 0.0);
    float dLee = min(x > c ? (x - c) * uD0.w * uD0.x : 1e3, (x2 > c2 && A2 > 0.4) ? (x2 - c2) * 0.9 * uD4.x : 1e3);
    gDune = vec4(dLee, h1 + h2, A + A2, lee);
    gBrink = vec3((x - c) * uD0.w * uD0.x, A - h1, A / uD0.y);
    gBrink2 = vec3((x2 - c2) * 0.9 * uD4.x, A2 - h2, A2);
    return ${FLOOR_Y.toFixed(1)} + h1 + h2 + macro + moundH(w);
  }
`;

// Aerial perspective shared by sky, sand and stone: optical depth with an exponential height falloff.
const ATMOS_GLSL = /* glsl */ `
  uniform vec3 uSunDir;
  uniform vec3 uSunCol;
  uniform vec3 uZenith;
  uniform vec3 uHorizon;
  uniform vec3 uAmb;
  uniform vec4 uFog;

  float airDepth(vec3 ro, vec3 rd, float t) {
    float k = 1.0 / uFog.y;
    float b = rd.y * k;
    float integ = abs(b) < 1e-5 ? t : (1.0 - exp(-b * t)) / b;
    return uFog.x * exp(-(ro.y - ${FLOOR_Y.toFixed(1)}) * k) * integ;
  }
  float miePhase(float mu) {
    float g = uFog.w;
    return (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * mu, 1.5) * 0.0796;
  }
  vec3 hazeColor(vec3 rd) {
    float mu = dot(rd, uSunDir);
    return uHorizon + uSunCol * (miePhase(mu) * uFog.z + 0.012 * (1.0 + mu * mu));
  }
  vec3 applyAir(vec3 col, vec3 rd, float t) {
    float T = exp(-airDepth(cameraPosition, rd, t));
    return col * T + hazeColor(rd) * (1.0 - T);
  }
`;

// Sky and far floor, without the sun disc and the range: the sky itself and the haze the monoliths fade into
const SKY_GLSL = /* glsl */ `
  uniform vec3 uSand;
  uniform vec4 uSky;
  uniform vec3 uPale;
  vec3 skyColor(vec3 d) {
    float mu = dot(d, uSunDir);
    float e = max(d.y, 0.0);
    // Deep zenith blue with the pale haze band held to the lowest few degrees
    float band = exp(-e * uSky.x);
    // Rayleigh whitening: paler, brighter blue toward the horizon, never grey
    vec3 zen = mix(uZenith * (1.25 - 0.5 * e), uPale, uSky.z * pow(1.0 - e, 3.0));
    // Tight sun-coloured aureole above the band; the broad haze lobe stays in the band
    float ag = 0.9;
    float aur = (1.0 - ag * ag) / pow(1.0 + ag * ag - 2.0 * ag * mu, 1.5) * 0.0796;
    vec3 aCol = uSunCol * aur * uFog.z * 0.15 * (1.0 - band);
    // The aureole replaces the blue under it rather than tinting it magenta
    return mix(zen, hazeColor(d), band) * (1.0 - clamp(dot(aCol, vec3(0.3, 0.5, 0.2)) * 0.6, 0.0, 0.7)) + aCol;
  }
  vec3 floorColor(vec3 d) {
    float t = (cameraPosition.y - ${FLOOR_Y.toFixed(1)}) / max(-d.y, 1e-4);
    return applyAir(uSand * (uSunCol * max(uSunDir.y, 0.0) * 0.9 + uZenith * 0.8), d, t);
  }
  vec3 backdrop(vec3 d) {
    return mix(skyColor(d), floorColor(d), smoothstep(0.0, -0.002, d.y));
  }
`;

// Sun shadow maps of the terrain and the pylons (orthographic depth): a fine cascade right around the camera inside a
// coarser one further out. Read with a blocker search and a penumbra that widens with the distance to the blocker.
// sunMapWeight fades the outer map toward its edges, where the analytic march takes over.
const PYSHADOW_GLSL = /* glsl */ `
  uniform sampler2D uPyMap;
  uniform sampler2D uPyMapN;
  uniform mat4 uPyVP;
  uniform mat4 uPyVPN;
  uniform vec4 uPyC;
  uniform vec3 uPyS;
  uniform vec3 uPySN;
  vec3 sunMapCoord(vec3 p) {
    vec4 c = uPyVP * vec4(p, 1.0);
    return c.xyz * 0.5 + 0.5;
  }
  float edgeWeight(vec3 m, float k) {
    float e = min(min(m.x, 1.0 - m.x), min(m.y, 1.0 - m.y));
    return smoothstep(0.0, k, e);
  }
  float sunMapWeight(vec3 m) {
    return uPyC.w < 0.5 ? 0.0 : edgeWeight(m, 0.05);
  }
  // Depth compare filtered across the four nearest texels, so map texels never show as steps
  float sunMapTap(sampler2D map, vec2 uv, float dR, float range) {
    vec2 res = vec2(textureSize(map, 0));
    vec2 st = uv * res - 0.5;
    vec2 i0 = floor(st);
    vec2 w = st - i0;
    vec2 t0 = (i0 + 0.5) / res, t1 = (i0 + 1.5) / res;
    float a = smoothstep(-0.25, 0.25, (texture2D(map, t0).r - dR) * range);
    float b = smoothstep(-0.25, 0.25, (texture2D(map, vec2(t1.x, t0.y)).r - dR) * range);
    float c = smoothstep(-0.25, 0.25, (texture2D(map, vec2(t0.x, t1.y)).r - dR) * range);
    float d = smoothstep(-0.25, 0.25, (texture2D(map, t1).r - dR) * range);
    return mix(mix(a, b, w.x), mix(c, d, w.x), w.y);
  }
  float cascadeLight(sampler2D map, vec3 m, vec3 S, float bias) {
    float dR = m.z - bias / S.z;
    vec2 m2uv = 1.0 / S.xy;
    float bSum = 0.0, bN = 0.0;
    for (int i = 0; i < 5; i++) {
      vec2 o = i == 0 ? vec2(0.0) : vec2(i == 1 ? 1.0 : (i == 2 ? -1.0 : 0.0), i == 3 ? 1.0 : (i == 4 ? -1.0 : 0.0)) * 2.0;
      vec2 uv = m.xy + o * m2uv;
      float dB = texture2D(map, uv).r;
      if (dB < dR) { bSum += dB; bN += 1.0; }
    }
    if (bN == 0.0) return 1.0;
    float gap = (dR - bSum / bN) * S.z;
    // Capped so the taps stay closer than a texel apart and never show as stacked copies of the edge
    float rad = clamp(0.15 + gap * 0.0095, 0.2, 0.8);
    float lit = 0.0;
    for (int i = 0; i < 12; i++) {
      float a = float(i) * 2.39996 + 0.5;
      vec2 o = vec2(cos(a), sin(a)) * rad * sqrt((float(i) + 0.5) / 12.0);
      lit += sunMapTap(map, m.xy + o * m2uv, dR, S.z);
    }
    return lit / 12.0;
  }
  // Fraction of the sun reaching p; bias in metres
  float sunMapLight(vec3 p, float bias) {
    if (uPyC.w < 0.5) return 1.0;
    vec4 cN = uPyVPN * vec4(p, 1.0);
    vec3 mN = cN.xyz * 0.5 + 0.5;
    float wN = edgeWeight(mN, 0.08);
    float lN = wN > 0.0 ? cascadeLight(uPyMapN, mN, uPySN, bias) : 1.0;
    if (wN >= 1.0) return lN;
    vec3 m = sunMapCoord(p);
    float lF = sunMapWeight(m) > 0.0 ? cascadeLight(uPyMap, m, uPyS, bias) : 1.0;
    return mix(lF, lN, wN);
  }
`;

// Monolith shapes on the unit box ([-0.5, 0.5] x [0, 1] x [-0.5, 0.5]); aPyVar = (shape, glyphs, glyph seed, break seed)
const PY_SHAPE_GLSL = /* glsl */ `
  attribute vec4 aPyPos;
  attribute vec4 aPyDim;
  attribute vec4 aPyVar;
  vec3 pyShape(vec3 p) {
    float y = p.y;
    vec2 xz = p.xz;
    float s = aPyVar.x;
    if (s < 0.5) {
      // Pylon: tapered, stepped crown, chamfered cap
      float k = 1.0 - y * 0.34;
      if (y > 0.82) k *= 0.84;
      if (y > 0.95) k *= 0.68;
      xz *= k;
    } else if (s < 1.5) {
      // Obelisk: slender taper and a pyramidion
      float k = 1.0 - min(y, 0.9) * 0.3;
      if (y > 0.9) k *= (1.0 - y) / 0.1;
      xz *= k;
    } else if (s < 2.5) {
      // Stele: a thin slab with a round-arched top
      if (y > 0.8) y = 0.8 + (y - 0.8) * sqrt(max(1.0 - 4.0 * xz.x * xz.x, 0.0));
    } else {
      // Snapped column: slight taper, a jagged slanted break
      xz *= 1.0 - y * 0.12;
      if (y > 0.99) y = 1.0 - 0.16 * fract(sin(dot(p.xz, vec2(12.9898, 78.233)) + aPyVar.w) * 43758.5453) - 0.2 * (p.x + 0.5);
    }
    return vec3(xz.x, y, xz.y);
  }
  vec3 pyWorld(vec3 lp) {
    float ct = cos(aPyPos.w), st = sin(aPyPos.w);
    vec3 rp = lp;
    rp.xy = mat2(ct, -st, st, ct) * rp.xy;
    return aPyPos.xyz + rp;
  }
`;

const fract = (x) => x - Math.floor(x);
function hash12(x, y) {
  let a = fract(x * 0.1031), b = fract(y * 0.1031), c = a;
  const d = a * (b + 33.33) + b * (c + 33.33) + c * (a + 33.33);
  a += d; b += d; c += d;
  return fract((a + b) * c);
}
function vnoise2(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y);
  let fx = x - ix, fy = y - iy;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const a = hash12(ix, iy), b = hash12(ix + 1, iy), c = hash12(ix, iy + 1), d = hash12(ix + 1, iy + 1);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}
const smoothstep = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export function createDesertDunesWorld(NOISE_GLSL) {
  const scene = new Scene();

  // Shared uniforms: every material references the same objects
  const U = {
    uTime: { value: 0 },
    uTravel: { value: 0 },
    uOrigin: { value: new Vector2() },
    uPortalPos: { value: new Vector3(0, 0, -290) },
    uPortalOpen: { value: 0 },
    uAccent: { value: new Color(1.45, 0.72, 0.16) },
    uSunDir: { value: new Vector3(0.62, 0.16, -0.77).normalize() },
    uSunCol: { value: new Color(2.75, 1.55, 0.72) },
    uZenith: { value: new Color(0.06, 0.13, 0.28) },
    uAmb: { value: new Color(0.1, 0.2, 0.5) },
    uHorizon: { value: new Color(0.82, 0.52, 0.28) },
    uFog: { value: new Vector4(0.001, 1400, 0.5, 0.76) },
    uD0: { value: new Vector4() },
    uD1: { value: new Vector4() },
    uD2: { value: new Vector4() },
    uD3: { value: new Vector4() },
    uD4: { value: new Vector4(100, 0, 0, 0) },
    uRidge: { value: new Vector2(1, 0) },
    uRidge2: { value: new Vector2(0, 1) },
    uSand: { value: new Color() },
    uPan: { value: new Color() },
    uSurf: { value: new Vector4() },
    uRipDir: { value: new Vector2(0, -1) },
    uShadow: { value: new Vector4(1, 1.6, 0.014, 0) },
    uSky: { value: new Vector4(5, 0, 0, 0) },
    uPale: { value: new Color() },
    uPlume: { value: new Vector4() },
    uLoop: { value: new Vector4(4 + SH_STEPS + SH_REFINE, 7, 3, 0) },
    uObCount: { value: 0 },
    uMound: { value: Array.from({ length: PY_MAX }, () => new Vector4()) },
    uMoundN: { value: 0 },
    uObA: { value: Array.from({ length: OB_MAX }, () => new Vector4()) },
    uObB: { value: Array.from({ length: OB_MAX }, () => new Vector4()) },
    uObC: { value: Array.from({ length: OB_MAX }, () => new Vector4()) },
    uStoneA: { value: new Color() },
    uPyMap: { value: null },
    uPyVP: { value: new Matrix4() },
    uPyC: { value: new Vector4() },
    uPyS: { value: new Vector3(1, 1, 1) },
    uPyMapN: { value: null },
    uPyVPN: { value: new Matrix4() },
    uPySN: { value: new Vector3(1, 1, 1) },
    uEye: { value: new Vector4() },
    uStoneB: { value: new Color() },
  };
  const dune = { d0: U.uD0.value, d1: U.uD1.value, d2: U.uD2.value, d3: U.uD3.value, d4: U.uD4.value, ridge: U.uRidge.value, ridge2: U.uRidge2.value };

  // JS twin of duneH (megalith footing)
  const prof = (x, c, qx, qy, qz) => {
    if (x < c) return Math.pow(Math.max(1 - Math.pow((c - x) / c, qx), 0), qy);
    const l = Math.pow(1 - Math.min((x - c) / (1 - c), 1), qz);
    return l < 0.22 ? ((l * l) / 0.22) * (2 - l / 0.22) : l;
  };
  function duneHeight(wx, wz, worldX) {
    const { d0, d1, d2, d3, d4, ridge, ridge2 } = dune;
    const u = wx * ridge.x + wz * ridge.y;
    const v = -wx * ridge.y + wz * ridge.x;
    const f = d1.y;
    const m1 = vnoise2(v * f, u * 0.6 * f);
    const m2 = vnoise2(wx * f * 3.1 + 5.2, wz * f * 3.1 + 1.3);
    let an = vnoise2(v * d1.z + 0.37, u * 0.35 * d1.z + 0.37);
    an += (1 - Math.abs(2 * an - 1) - an) * d2.w * 0.55;
    const phase = u / d0.x + (m1 - 0.5) * d1.x + (m2 - 0.5) * d1.x * 0.3 - (an - 0.5) * (1 - d2.w) * 0.45;
    const cell = Math.floor(phase);
    const corr = smoothstep(d2.x * 0.8, d2.x * 3.2, Math.abs(worldX + (vnoise2(wz * 0.0035, 7.1) - 0.5) * d2.x * 1.3) + (m2 - 0.5) * d2.x * 1.2);
    const A = d0.y * (1 + (an * 1.8 - 1) * d0.z) * (d2.y + (1 - d2.y) * corr);
    const x = (phase - cell) / d0.w;
    const cT = 1 - Math.min(0.6, Math.max(0.08, (d3.z * A) / (d3.w * d0.x * d0.w)));
    const c = cT + (0.5 + d1.w * (m1 - 0.5) * 2 - cT) * d2.w;
    const h1 = A * prof(x, c, d3.x, d3.y, d3.z);
    const ph2 = (wx * ridge2.x + wz * ridge2.y) / d4.x + (m2 - 0.5) * d4.z + (m1 - 0.5) * d4.z * 0.6;
    const cell2 = Math.floor(ph2);
    const x2 = (ph2 - cell2) / 0.9;
    const an2 = vnoise2((-wx * ridge2.y + wz * ridge2.x) * ((2.2 - 1.1 * d4.w) / d4.x), cell2 * 5.13 + 0.71);
    const rel = h1 / Math.max(A, 1);
    const k = 1 + (smoothstep(0.04, 0.3, rel) * (1 - smoothstep(0.38, 0.62, rel)) - 1) * d4.w;
    const A2 = d4.y * smoothstep(0.25, 0.75, an2) * k * (d2.y + (1 - d2.y) * corr);
    const c2 = 1 - Math.min(0.6, Math.max(0.1, (d3.z * A2) / (d3.w * d4.x * 0.9)));
    const h2 = A2 * prof(x2, c2, 2 - 0.75 * d4.w, 1.3 - 0.15 * d4.w, d3.z);
    const macro = (vnoise2(wx * 0.0023 + 3.7, wz * 0.0023 + 3.7) - 0.5 + (m2 - 0.5) * 0.3) * d2.z * (0.15 + 0.85 * corr);
    return FLOOR_Y + h1 + h2 + macro;
  }

  // 1. Sky: gradient + Mie aureole, a distant range on the horizon, and the far desert floor below it
  const skyMat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: U,
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = position;
        vec4 clip = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position = clip.xyww;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      varying vec3 vDir;
      ${NOISE_GLSL}
      ${ATMOS_GLSL}
      ${SKY_GLSL}

      void main() {
        vec3 d = normalize(vDir);
        float mu = dot(d, uSunDir);
        vec3 col = skyColor(d);
        // Small clipped disc plus a tight core glow, so bloom (round on screen) sets its look rather than the wide-angle stretch
        col += uSunCol * (smoothstep(0.999955, 0.999975, mu) * 80.0 + pow(max(mu, 0.0), 6000.0) * 3.0);

        // Distant mountain range, mostly lost in the air
        if (uSky.y > 0.0 && d.y > -0.01 && d.y < 0.05) {
          float az = atan(d.x, -d.z);
          float ridge = fbm2(vec2(az * 2.6, 3.1));
          float rh = uSky.y * (0.004 + 0.034 * smoothstep(0.25, 0.85, ridge) + 0.004 * vnoise2(vec2(az * 40.0, 0.5)));
          float m = smoothstep(rh + 0.0006, rh - 0.0006, d.y);
          float face = vnoise2(vec2(az * 90.0, d.y * 900.0));
          vec3 rock = vec3(0.3, 0.26, 0.24) * (uZenith * 2.2 + uSunCol * 0.18 * (0.6 + 0.6 * face));
          col = mix(col, mix(hazeColor(d), rock, 0.32 - 0.12 * smoothstep(0.0, 0.03, rh - d.y)), m);
        }
        // Far desert floor below the horizon, fogged like the terrain
        if (d.y < 0.0) col = mix(col, floorColor(d), smoothstep(0.0, -0.002, d.y));

        if (uPortalOpen > 0.005) {
          float pAlign = max(dot(d, normalize(uPortalPos)), 0.0);
          col += uAccent * 0.65 * pow(pAlign, 10.0) * uPortalOpen;
          col += (uAccent + vec3(0.55)) * pow(pAlign, 85.0) * 1.4 * uPortalOpen;
        }
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const sky = new Mesh(new SphereGeometry(650, 48, 32), skyMat);
  sky.renderOrder = 5;
  sky.frustumCulled = false;
  scene.add(sky);

  // 2. Terrain: three nested world-locked grids, each sunk under the finer one it surrounds
  const S = LOW_END ? 2 : 1;
  const LODS = [
    { cell: 1.0 * S, halfX: 220, zMin: -250, zMax: 30 },
    { cell: 2.2 * S, halfX: 600, zMin: -600, zMax: 30 },
    { cell: 7.0 * S, halfX: 1120, zMin: -930, zMax: 30 },
  ];
  function buildGrid(lod, inner) {
    const w = lod.halfX * 2, dz = lod.zMax - lod.zMin;
    const nx = Math.round(w / lod.cell), nz = Math.round(dz / lod.cell);
    const geo = new PlaneGeometry(w, dz, nx, nz);
    geo.rotateX(-Math.PI / 2);
    geo.translate(0, 0, (lod.zMax + lod.zMin) / 2);
    const count = geo.attributes.position.count;
    const grid = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      grid[i * 4] = lod.cell;
      grid[i * 4 + 1] = inner ? inner.halfX : 0;
      grid[i * 4 + 2] = inner ? inner.zMin : 0;
      grid[i * 4 + 3] = inner ? inner.zMax : 0;
    }
    geo.setAttribute("aGrid", new BufferAttribute(grid, 4));
    if (inner) {
      // Drop quads that sit well inside the finer grid
      const pos = geo.attributes.position;
      const idx = geo.index.array;
      const keep = [];
      const m = lod.cell * 2.5;
      const inside = (i) => Math.abs(pos.getX(i)) < inner.halfX - m && pos.getZ(i) > inner.zMin + m && pos.getZ(i) < inner.zMax - m;
      for (let t = 0; t < idx.length; t += 3) {
        if (inside(idx[t]) && inside(idx[t + 1]) && inside(idx[t + 2])) continue;
        keep.push(idx[t], idx[t + 1], idx[t + 2]);
      }
      geo.setIndex(keep);
    }
    // Near triangles first (rows run far to near), so dunes hidden behind nearer ones fail the depth test before shading
    const idx = geo.index.array;
    const rev = new idx.constructor(idx.length);
    for (let t = 0, n = idx.length / 3; t < n; t++) rev.set(idx.subarray((n - 1 - t) * 3, (n - t) * 3), t * 3);
    geo.setIndex(new BufferAttribute(rev, 1));
    return geo;
  }

  const duneMat = new ShaderMaterial({
    uniforms: U,
    vertexShader: /* glsl */ `
      attribute vec4 aGrid;
      uniform vec4 uEye;
      uniform float uTravel;
      uniform vec2 uOrigin;
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying vec2 vBrink;
      varying float vShadowY;
      ${NOISE_GLSL}
      ${DUNE_GLSL}

      void main() {
        vec3 p = position;
        float cell = aGrid.x;
        p.z += mod(uTravel, cell);
        vec2 wuv = vec2(p.x, p.z - uTravel) + uOrigin;
        // Round the crest kink over a width that grows with distance, the same in every grid, so silhouettes match where grids meet
        float hs = 0.0;
        float dist = length(p.xz - uEye.xz);
        // The sun pass rounds every crest by the same width wherever the camera is, so shadows stay put on the sand,
        // and wider than a cell: a crest crossing the grid at an angle zig-zags, and a low sun stretches that into steps
        float d = uEye.w > 0.0 ? max(cell * 3.0, 3.0) : max(cell, dist * 0.012);
        vBrink = vec2(-1e3, cell);
        // Across the main crests only: that is where the kink is
        // In the visible pass two more taps give the surface the sun pass draws here, so shadow lookups can match it
        float dS = max(cell * 3.0, 3.0), hS = 0.0, h0 = 0.0;
        for (int i = 0; i < int(uLoop.z) + 2; i++) {
          if (i == 3 && uEye.w > 0.0) break;
          vec2 o = uRidge * (i == 1 ? d : (i == 2 ? -d : (i == 3 ? dS : (i == 4 ? -dS : 0.0))));
          float h = duneH(wuv + o, p.x + o.x);
          if (i < 3) hs += h * (i == 0 ? 0.5 : 0.25);
          else hS += h * 0.25;
          if (i == 0) { vBrink = vec2(gBrink.x, cell); h0 = h; }
        }
        // The far edge sinks onto the flat desert floor the sky draws beyond it
        float sink = smoothstep(${FAR0.toFixed(1)}, ${FAR1.toFixed(1)}, dist);
        vShadowY = mix(h0 * 0.5 + hS, ${FLOOR_Y.toFixed(1)}, sink);
        p.y = mix(hs, ${FLOOR_Y.toFixed(1)}, sink);
        if (aGrid.y > 0.0) {
          float inside = min(aGrid.y - abs(p.x), min(p.z - aGrid.z, aGrid.w - p.z));
          p.y -= 3.0 * smoothstep(cell, cell * 2.0, inside);
        }
        vWuv = wuv;
        vec4 wp = modelMatrix * vec4(p, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uSand;
      uniform vec3 uPan;
      uniform vec4 uSurf;
      uniform vec2 uRipDir;
      uniform vec4 uShadow;
      uniform vec4 uObA[${OB_MAX}];
      uniform vec4 uObB[${OB_MAX}];
      uniform vec4 uObC[${OB_MAX}];
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying vec2 vBrink;
      varying float vShadowY;
      ${NOISE_GLSL}
      ${DUNE_GLSL}
      ${ATMOS_GLSL}
      ${PYSHADOW_GLSL}

      // Occlusion by a brink at signed distance db across its ridge (direction cosine su with the sun), seen from tap ti
      float crestOcc(float db, float su, float ti, float hcr, float hc, float tanE, float tMax) {
        if (abs(su) < 0.04) return 1e3;
        float tc = ti - db / su;
        if (tc < 0.3 || tc > tMax) return 1e3;
        float oc = (hc + tc * tanE - hcr) / (tc * uShadow.z + 0.25);
        // Trust fades with the distance extrapolated along the ridge and with a grazing sun, so no hard cut-off edge
        float w = (1.0 - smoothstep(25.0, 45.0, abs(tc - ti))) * smoothstep(0.04, 0.12, abs(su));
        return mix(max(oc, 1.0), oc, w);
      }

      void main() {
        vec3 toP = vWorldPos - cameraPosition;
        float tHit = length(toP);
        vec3 rd = toP / tHit;
        vec3 V = -rd;
        vec3 L = uSunDir;

        // The mesh rounds the crest over a cell, exposing a strip of the back-facing slip face; shade that strip as the brink
        vec2 base = vWuv;
        float vx = dot(V.xz, uRidge), zone = vBrink.y * 2.0;
        if (vBrink.x >= 0.0 && vBrink.x < zone && uD3.w * vx + V.y < 0.0) base -= uRidge * (vBrink.x + 0.03);
        float bx = vWorldPos.x + base.x - vWuv.x;

        // One heightfield call site: taps 0-3 give the normal, the rest march toward the sun
        float eps = 0.035 + tHit * 0.0028;
        float sl = max(length(L.xz), 1e-4);
        vec2 sun2 = L.xz / sl;
        float tanE = L.y / sl;
        vec2 tg = vec2(-uRidge.y, uRidge.x);
        float hc = 0.0, hp = 0.0, hm = 0.0, hz = 0.0, dlM = 0.0, occ = 1e3, occC = 1e3, occR = 1e3, t = 0.0, kb = 1.0;
        float su = dot(sun2, uRidge), su2 = dot(sun2, uRidge2);
        float tMax = uShadow.x * ${SH_STEPS.toFixed(1)} * ${SH_STEPS.toFixed(1)} + uShadow.y * ${SH_STEPS.toFixed(1)};
        vec4 aux = vec4(0.0);
        float wMap = sunMapWeight(sunMapCoord(vWorldPos));
        for (int i = 0; i < int(uLoop.x); i++) {
          // Inside the sun map only the normal taps are needed
          if (i == 4 && wMap >= 1.0) break;
          float k = float(i - 3);
          // Deep in shadow: further taps can only lower occ, and nothing below -0.2 changes the result
          if (i > 4 && occ <= -0.2) break;
          // Past the march: bisect around the tightest tap, only for pixels in the penumbra
          if (i >= ${4 + SH_STEPS}) {
            if (occ <= 0.0 || occ > 4.0) break;
            if (i == ${4 + SH_STEPS}) occC = occ;
            k = max(kb + (i == ${4 + SH_STEPS} ? -0.5 : (i == ${5 + SH_STEPS} ? 0.5 : (i == ${6 + SH_STEPS} ? -0.25 : 0.25))), 0.25);
          }
          t = uShadow.x * k * k + uShadow.y * k;
          vec2 o = i == 1 ? uRidge * eps : (i == 2 ? tg * eps : (i == 3 ? -uRidge * eps : (i > 3 ? sun2 * t : vec2(0.0))));
          float h = duneH(base + o, bx + o.x);
          if (i == 0) { hc = h; aux = gDune; dlM = gBrink.x; }
          else if (i == 1) hp = h;
          else if (i == 2) hz = h;
          else if (i == 3) hm = h;
          else {
            float oc = (hc + t * tanE - h) / (t * uShadow.z + 0.25);
            if (oc < occ) { occ = oc; kb = k; }
          }
          // Brinks are knife edges that taps straddle: locate each family's brink on the sun ray from this tap's own dune and test its height
          if (i == 0 || i > 3) {
            float ti = i == 0 ? 0.0 : t;
            if (gBrink.z > 0.05) occR = min(occR, crestOcc(gBrink.x, su, ti, h - gDune.y + gBrink.z * uD0.y, hc, tanE, tMax));
            if (gBrink2.z > 0.4) occR = min(occR, crestOcc(gBrink2.x, su2, ti, h + gBrink2.y, hc, tanE, tMax));
          }
        }
        // Refined result fades back to the coarse one before the refinement gate, so the gate leaves no edge
        occ = occC > 999.0 ? occ : mix(occ, occC, smoothstep(2.5, 4.0, occC));
        occ = min(occ, occR);
        // One-sided slopes across the wind, picked by the side of the main brink and blended over a pixel, so crests are crisp but not aliased
        float fwB = max(fwidth(vBrink.x), 1e-3);
        float wl = (aux.w > 0.5 && dlM < -fwB) ? 1.0 : smoothstep(-fwB, fwB, dlM);
        float gR = mix((hc - hm) / eps, (hp - hc) / eps, wl);
        vec2 G = uRidge * gR + tg * ((hz - hc) / eps);
        vec2 dn = -G;
        float slope = length(dn);
        dn /= max(slope, 1e-4);
        vec3 N0 = normalize(vec3(-G.x, 1.0, -G.y));
        // Sun map near the camera, the analytic march beyond it, blended over the map's edge
        float shadow = smoothstep(0.0, 1.0, occ);
        if (wMap > 0.0) {
          // Far terrain is rounded more than the sun pass rounds its casters: lift the lookup by the extra crest loss
          // Looked up on the surface the sun pass drew, which is rounded differently from the visible one
          float sm = sunMapLight(vec3(vWorldPos.x, vShadowY, vWorldPos.z) + N0 * 0.35, 0.3);
          shadow = mix(shadow, sm, wMap);
          occ = mix(occ, sm * 0.8, wMap);
        }

        float lee = aux.w * smoothstep(0.3, 0.5, slope);
        float pan = uSurf.x * (1.0 - smoothstep(0.15, 2.2, aux.y)) * (1.0 - smoothstep(0.08, 0.2, slope));

        // Wind ripples: world-locked, faded by their own screen frequency, none on slip faces or clay
        vec2 rw = uRipDir;
        // Warp gradient stays well under the ripple frequency, so crests bend at most ~15 degrees and never close into loops
        float warp = (vnoise2(vWuv * 0.03) - 0.5) * 5.0 + (vnoise2(vWuv * 0.17 + 4.1) - 0.5) * 0.55;
        float lam = 0.72 * uSurf.y;
        float fwp = length(fwidth(vWuv)) / lam;
        float aaR = 1.0 - smoothstep(0.18, 0.45, fwp);
        float rPatch = vnoise2(vWuv * 0.05 + 9.0);
        float rAmp = uSurf.z * (1.0 - 0.5 * smoothstep(30.0, 160.0, tHit)) * aaR * (1.0 - lee) * (1.0 - 0.75 * pan) * (0.45 + 0.55 * smoothstep(0.3, 0.7, rPatch));
        // Two ripple trains blended by a mask: their seams make the Y-junctions of real ripple fields
        vec2 rwB = vec2(rw.x * 0.985 - rw.y * 0.17, rw.y * 0.985 + rw.x * 0.17);
        float thA = 6.2831853 * (dot(vWuv, rw) / lam + warp);
        float thB = 6.2831853 * (dot(vWuv, rwB) / (lam * 1.13) + warp * 0.8 + 0.37);
        float sel = smoothstep(0.35, 0.65, vnoise2(vWuv * 0.21 + 1.7));
        float dhA = cos(thA) - 0.55 * cos(2.0 * thA) + 0.2 * cos(3.0 * thA);
        float dhB = cos(thB) - 0.55 * cos(2.0 * thB) + 0.2 * cos(3.0 * thB);
        float dh = mix(dhA, dhB, sel);
        vec2 rdir = normalize(mix(rw, rwB, sel));
        float fine = vnoise2(vWuv * 3.3) - 0.5;
        // Coarser megaripples keep the slopes textured once the fine ripples have faded
        float thM = 6.2831853 * (dot(vWuv, rw) / (lam * 6.0) + warp * 0.21);
        float aaM = 1.0 - smoothstep(0.15, 0.4, fwp / 6.0);
        float megaAmp = uSurf.z * aaM * (1.0 - lee) * (1.0 - 0.75 * pan) * (0.25 + 0.75 * smoothstep(0.4, 0.8, vnoise2(vWuv * 0.017 + 2.3)));
        float dhM = cos(thM) - 0.5 * cos(2.0 * thM);
        vec2 rg = rdir * dh * 0.055 * rAmp + rw * dhM * 0.035 * megaAmp + vec2(fine) * 0.05 * (1.0 - smoothstep(0.15, 0.4, fwp * lam * 3.3));
        // Grain-flow lobes down slip faces: shallow channels along the fall line (slip faces face downwind)
        vec2 cs = vec2(-uRidge.y, uRidge.x);
        float gx = dot(vWuv, cs) * 0.75 + vnoise2(vWuv * 0.04 + 5.5) * 6.0;
        float gl0 = dot(vWuv, uRidge) * 0.06;
        float gf = vnoise2(vec2(gx, gl0));
        float gf2 = vnoise2(vec2(gx + 0.1, gl0));
        float lobe = smoothstep(0.45, 0.8, vnoise2(vec2(gx * 0.5, gl0 * 3.0) + 7.7));
        rg += cs * (gf2 - gf) * 1.2 * lobe * lee * (1.0 - smoothstep(0.15, 0.4, fwp * lam));
        vec3 g3 = vec3(rg.x, 0.0, rg.y);
        vec3 N = normalize(N0 - (g3 - N0 * dot(g3, N0)));

        // Albedo: tonal drift, lighter crests, avalanche grain-flow streaks on slip faces, clay pans
        float tone = vnoise2(vWuv * 0.021 + 2.0) + (vnoise2(vWuv * 0.0061 + 6.0) - 0.5) * 0.7;
        vec3 alb = uSand * (0.9 + 0.2 * tone) * (1.0 + 0.06 * smoothstep(0.6, 1.0, aux.y / max(aux.z, 1.0)));
        float flow = vnoise2(vec2(gx * 1.5, gl0 * 0.8));
        alb *= 1.0 + lee * (flow - 0.5) * 0.06 * (1.0 - smoothstep(0.2, 0.5, fwp * lam * 1.1));
        // Aeolian streaks: long faint bands of finer and coarser sand lying along the wind
        float al0 = dot(vWuv, uRipDir), ac0 = dot(vWuv, vec2(-uRipDir.y, uRipDir.x));
        alb *= 0.95 + 0.1 * vnoise2(vec2(ac0 * 0.07, al0 * 0.008));
        alb = mix(alb, uPan * (0.88 + 0.24 * vnoise2(vWuv * 0.13)), pan);
        alb *= 1.0 - max(-dh, 0.0) * 0.025 * rAmp;
        // Grain speckle below the ripple scale, faded before it aliases
        float fwu = fwp * lam;
        float spk = (vnoise2(vWuv * 4.7 + 3.3) - 0.5) * (1.0 - smoothstep(0.03, 0.1, fwu)) + (vnoise2(vWuv * 1.3 + 8.1) - 0.5) * (1.0 - smoothstep(0.1, 0.35, fwu));
        alb *= 1.0 + spk * 0.08;

        // Pylon shadows from the sun-view map, and contact darkening around the nearest feet
        float obAO = 1.0;
        for (int i = 0; i < uObCount; i++) {
          vec4 a = uObA[i];
          vec4 b = uObB[i];
          vec2 q = abs(vWorldPos.xz - a.xz) - b.zw;
          float dBox = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
          float ring = 1.0 - smoothstep(-0.3, uObC[i].w * 2.6, dBox);
          obAO = min(obAO, 1.0 - a.w * 0.55 * ring * ring);
        }

        // Light: sun with soft cast shadows and a backscatter lobe, sky dome, warm bounce from lit sand
        float ndl = max(dot(N, L), 0.0);
        float ndl0 = dot(N0, L);
        float back = pow(max(dot(V, L), 0.0), 6.0) * 0.25;
        vec3 sun = uSunCol * ndl * smoothstep(-0.02, 0.3, ndl) * smoothstep(-0.12, 0.08, ndl0) * shadow * (1.0 + back);
        // Sky dome brighter toward the sun's side, so relief stays readable in shade
        vec3 skyAmb = mix(uHorizon * 0.5, uAmb, 0.5 + 0.5 * N.y) * (0.75 + 0.25 * N.y) * (1.0 + 0.3 * dot(N.xz, sun2));
        vec3 bounce = uSand * uSunCol * (max(L.y, 0.05) * 0.16 + 0.05) * (1.0 - N0.y * 0.5);
        float cav = 0.8 + 0.2 * smoothstep(-0.2, 0.6, occ);
        vec3 col = alb * (sun + (skyAmb + bounce) * cav * obAO);

        // Quartz/gypsum glints, only where the cells are larger than a pixel
        vec2 gc = vWuv * 26.0;
        float fwg = length(fwidth(gc));
        float gl = step(0.993, hash12(floor(gc))) * (1.0 - smoothstep(0.25, 0.6, fwg));
        vec3 H = normalize(L + V);
        col += uSunCol * gl * pow(max(dot(N, H), 0.0), 24.0) * 2.5 * uSurf.w * shadow;

        // Blowing sand: saltation veils streaming downwind and spindrift off the crests
        if (uShadow.w > 0.01 && tHit < 320.0) {
          vec2 wd = uRipDir;
          float al = dot(vWuv, wd), ac = dot(vWuv, vec2(-wd.y, wd.x));
          float n1 = vnoise2(vec2(ac * 0.13, al * 0.02 - uTime * 0.35));
          float n2 = vnoise2(vec2(ac * 2.6, al * 0.2 - uTime * 3.0));
          float veil = smoothstep(0.55, 0.9, n1) * smoothstep(0.5, 0.85, n2) * uShadow.w * (1.0 - smoothstep(140.0, 320.0, tHit));
          vec3 veilCol = mix(col * 1.08, hazeColor(rd) * 0.6 + uSunCol * 0.12 * (1.0 + 2.0 * pow(max(dot(rd, L), 0.0), 4.0)), shadow);
          col = mix(col, veilCol, clamp(veil * 0.2, 0.0, 0.3));
        }

        if (uPortalOpen > 0.01) {
          vec3 toPo = uPortalPos - vWorldPos;
          float pd = length(toPo);
          col += alb * uAccent * 3.0 * max(dot(N, toPo / max(pd, 0.001)), 0.0) / (1.0 + pd * pd * 0.0011) * uPortalOpen;
        }

        // Matches the sky's flat far floor where the terrain has sunk onto it
        float farK = smoothstep(${FAR0.toFixed(1)}, ${FAR1.toFixed(1)}, length(vWorldPos.xz - cameraPosition.xz));
        col = mix(col, uSand * (uSunCol * max(L.y, 0.0) * 0.9 + uZenith * 0.8), farK);
        gl_FragColor = vec4(applyAir(col, rd, tHit), 1.0);
      }
    `,
  });
  const lodMeshes = LODS.map((lod, i) => {
    const m = new Mesh(buildGrid(lod, i > 0 ? LODS[i - 1] : null), duneMat);
    m.frustumCulled = false;
    m.renderOrder = 1 + i * 0.1;
    scene.add(m);
    return m;
  });

  // 3. Monoliths: a field of colossal stones (pylons, obelisks, steles, snapped columns), sunk into the dunes and
  // footed on them each frame. One subdivided box, shaped per instance in the vertex shader.
  const pyGeo = new BoxGeometry(1, 1, 1, 6, 16, 3);
  pyGeo.translate(0, 0.5, 0);
  const pyPos = new InstancedBufferAttribute(new Float32Array(PY_MAX * 4), 4);
  const pyDim = new InstancedBufferAttribute(new Float32Array(PY_MAX * 4), 4);
  const pyVar = new InstancedBufferAttribute(new Float32Array(PY_MAX * 4), 4);
  pyPos.setUsage(DynamicDrawUsage);
  pyGeo.setAttribute("aPyPos", pyPos);
  pyGeo.setAttribute("aPyDim", pyDim);
  pyGeo.setAttribute("aPyVar", pyVar);
  const obMesh = new InstancedMesh(pyGeo, null, PY_MAX);
  obMesh.frustumCulled = false;
  // Before the sand, so the dunes behind a pylon are never shaded
  obMesh.renderOrder = 0.9;
  const obMat = new ShaderMaterial({
    uniforms: U,
    vertexShader: /* glsl */ `
      ${PY_SHAPE_GLSL}
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec4 vInfo;
      flat varying vec4 vVar;
      flat varying vec3 vDim;

      void main() {
        vec3 sp = pyShape(position);
        vec3 lp = sp * aPyDim.xyz;
        vec3 wp = pyWorld(lp);
        vWorldPos = wp;
        vObjPos = lp;
        vInfo = vec4(aPyDim.y, aPyDim.w, sp.y, 0.0);
        vVar = aPyVar;
        vDim = aPyDim.xyz;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravel;
      uniform vec2 uOrigin;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uStoneA;
      uniform vec3 uStoneB;
      uniform vec4 uShadow;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec4 vInfo;
      flat varying vec4 vVar;
      flat varying vec3 vDim;
      ${NOISE_GLSL}
      ${DUNE_GLSL}
      ${ATMOS_GLSL}
      ${SKY_GLSL}
      ${PYSHADOW_GLSL}

      // Sine-free hash: stable for any input, so one stone's sign never differs between pixels
      float hash21(vec2 p) {
        vec3 p3 = fract(vec3(p.xyx) * 0.1031);
        p3 += dot(p3, p3.yzx + 33.33);
        return fract((p3.x + p3.y) * p3.z);
      }
      float sdBox(vec2 p, float h) {
        vec2 q = abs(p) - h;
        return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
      }
      // A carved sign up the face (p in metres: across the face, height on the stone): a straight line from v0 to the
      // top shape, broken by rings and squares, each centred on a masonry block; the line stops short of them.
      // Per pixel only the block under p matters, since a shape never reaches past its block. Returns the groove mask.
      float emblem(vec2 p, float v0, float v1, float seed) {
        const float BLOCK = 1.0 / 0.24;
        // Course lines sit at (k + 0.5) * BLOCK, so block centres are at k * BLOCK
        float k = floor(p.y / BLOCK + 0.5);
        float ck = k * BLOCK;
        float kTop = floor(v1 / BLOCK);
        float h = hash21(vec2(k, seed)), h2 = hash21(vec2(seed, k * 1.3));
        bool shape = k == kTop || (h > 0.5 && ck > v0 + BLOCK * 0.5);
        float r = 0.5 + h2 * 0.2;
        float lineD = max(abs(p.x), max(v0 - p.y, p.y - kTop * BLOCK));
        float d = lineD;
        if (shape && k <= kTop) {
          vec2 q = p - vec2(0.0, ck);
          float sd = h2 < 0.5 ? abs(length(q) - r) : abs(sdBox(q, r * 0.85));
          d = min(max(lineD, r + 0.3 - abs(q.y)), sd);
        }
        float aa = fwidth(p.y) * 1.5;
        return 1.0 - smoothstep(0.1 - aa, 0.1 + aa, d);
      }

      void main() {
        vec3 toP = vWorldPos - cameraPosition;
        float tHit = length(toP);
        vec3 rd = toP / tHit;
        vec3 L = uSunDir;
        vec3 op = vObjPos + vec3(vInfo.y * 3.7, 0.0, vInfo.y * 1.3);

        // Sandblasted sandstone: eroded bedding grooves, pitting; bump from screen derivatives
        float n1 = fbm3(op * vec3(0.13, 0.06, 0.13));
        float n2 = fbm3(op * vec3(0.9, 0.4, 0.9));
        float bedPh = vObjPos.y * 0.55 + n1 * 7.0;
        float bed = smoothstep(0.55, 1.0, abs(sin(bedPh)));
        // Masonry courses, and a recessed carved band on some pylons
        float course = smoothstep(0.06, 0.015, abs(fract(vObjPos.y * 0.24) - 0.5));
        float band = fract(vInfo.y * 0.37) > 0.75 ? smoothstep(0.016, 0.004, abs(vInfo.z - 0.72)) : 0.0;
        vec3 dpx = dFdx(vWorldPos), dpy = dFdy(vWorldPos);
        vec3 N = normalize(cross(dpx, dpy));
        if (dot(N, rd) > 0.0) N = -N;
        vec3 Nf = N;
        // Glyph panels on the broad faces of some stones
        float glyph = 0.0;
        if (vVar.y > 0.5) {
          bool sideX = abs(N.x) > abs(N.z);
          float u = sideX ? vObjPos.z : vObjPos.x;
          float halfU = 0.5 * (sideX ? vDim.z : vDim.x) * (1.0 - vInfo.z * 0.3);
          float v = vObjPos.y;
          float h = vInfo.x;
          // One sign up the middle of the face at a fixed size, from just above the sand to near the top
          float v0 = h * 0.12, v1 = h * (vVar.x > 1.5 && vVar.x < 2.5 ? 0.74 : 0.8);
          glyph = step(1.4, halfU) * emblem(vec2(u, v), v0, v1, vVar.z + (sideX ? 17.0 : 0.0) + (N.x + N.z > 0.0 ? 5.0 : 0.0));
        }
        float hgt = n1 * 1.2 + n2 * 0.4 - bed * 0.35 - course * 0.5 - band * 0.6;
        vec3 r1 = cross(dpy, N), r2 = cross(N, dpx);
        float det = dot(dpx, r1);
        vec3 grad = sign(det) * (dFdx(hgt) * r1 + dFdy(hgt) * r2);
        N = normalize(abs(det) * N - grad * 0.7 * (1.0 - smoothstep(60.0, 220.0, tHit)));

        vec3 stone = mix(uStoneA, uStoneB, smoothstep(0.3, 0.75, n1 + (n2 - 0.5) * 0.4));
        stone *= (1.0 - bed * 0.1) * (1.0 - course * 0.3) * (1.0 - band * 0.45) * (1.0 - glyph * 0.4);
        // Gold inlay in the glyphs of some stones, a smooth surface without the stone's bump
        float gold = vVar.y > 1.5 ? glyph : 0.0;
        N = normalize(mix(N, Nf, gold));
        stone = mix(stone, vec3(0.55, 0.36, 0.1), gold);
        // Desert varnish: dark streaks hanging from the top
        float vx = dot(vObjPos.xz, vec2(0.7, 0.7));
        float varnish = smoothstep(0.5, 0.8, vnoise2(vec2(vx * 0.8, vObjPos.y * 0.025 + vInfo.y)));
        stone *= 1.0 - varnish * 0.4 * smoothstep(0.3, 0.9, vInfo.z);

        // Dune shadow on the stone; tap 0 is the sand surface under this point
        float sl = max(length(L.xz), 1e-4);
        vec2 sun2 = L.xz / sl;
        float tanE = L.y / sl;
        vec2 wuv = vec2(vWorldPos.x, vWorldPos.z - uTravel) + uOrigin;
        float occ = 1e3, t = 0.0, hS = 0.0;
        float wMap = sunMapWeight(sunMapCoord(vWorldPos));
        for (int i = 0; i < int(uLoop.y); i++) {
          if (i == 1 && wMap >= 1.0) break;
          float h = duneH(wuv + sun2 * t, vWorldPos.x + sun2.x * t);
          if (i == 0) hS = h;
          else occ = min(occ, (vWorldPos.y + t * tanE - h) / (t * uShadow.z + 0.3));
          t = t == 0.0 ? 4.0 : t * 2.0;
        }
        float shadow = mix(smoothstep(0.0, 1.0, occ), sunMapLight(vWorldPos + N * 0.5, 0.6), wMap);

        // Sand banked against the foot in a ragged drift, a sand-coloured dust tint fading up the first metres, dust on ledges
        float above = vWorldPos.y - hS;
        float driftH = 0.5 + 1.6 * vnoise2(vec2(dot(vObjPos.xz, vec2(0.8, 0.6)) * 0.35 + vInfo.y, vInfo.y * 3.1)) + (n2 - 0.5) * 0.9;
        float drift = 1.0 - smoothstep(driftH - 0.45, driftH + 0.35, above);
        float dust = 1.0 - smoothstep(0.0, 6.0 + 3.0 * n1, above);
        stone = mix(stone, stone * 1.15 + 0.015, dust * 0.4);
        stone = mix(stone, uSand * 0.82, dust * dust * 0.55);
        stone = mix(stone, uSand * 0.85, smoothstep(0.55, 0.95, N.y) * 0.5);
        stone = mix(stone, uSand, drift);
        N = normalize(mix(N, vec3(0.0, 1.0, 0.0), drift * 0.6));

        float ndl = max(dot(N, L), 0.0);
        vec3 skyAmb = mix(uHorizon * 0.5, uAmb, 0.5 + 0.5 * N.y);
        vec3 bounce = uSand * uSunCol * (max(L.y, 0.05) * 0.3 + 0.05) * (0.6 - 0.4 * N.y);
        float ao = (0.45 + 0.55 * smoothstep(0.0, 4.5, above - driftH * 0.5)) * (0.75 + 0.25 * smoothstep(0.2, 0.7, hgt));
        vec3 col = stone * (uSunCol * ndl * shadow + (skyAmb + bounce) * ao);

        if (uPortalOpen > 0.01) {
          vec3 toPo = uPortalPos - vWorldPos;
          float pd = length(toPo);
          col += stone * uAccent * 3.0 * max(dot(N, toPo / max(pd, 0.001)), 0.0) / (1.0 + pd * pd * 0.0011) * uPortalOpen;
        }
        // The inlay glows faintly and catches the sun like metal
        col += gold * (vec3(1.0, 0.58, 0.18) * (0.22 + 0.08 * sin(uTime * 0.7 + vVar.z)) + uSunCol * vec3(1.0, 0.75, 0.4) * pow(max(dot(reflect(rd, Nf), L), 0.0), 8.0) * shadow * 0.5);
        // Dissolve into the backdrop well before the far end of the field, where pylons wrap round
        float fade = smoothstep(${PY_FADE0.toFixed(1)}, ${PY_FADE1.toFixed(1)}, length(vWorldPos.xz - cameraPosition.xz));
        gl_FragColor = vec4(mix(applyAir(col, rd, tHit), backdrop(rd), fade), 1.0);
      }
    `,
  });
  obMesh.material = obMat;
  scene.add(obMesh);

  // Sun-view map of the pylons: distance toward the sun, nearest wins by the depth test
  const makeMap = () => {
    const rt = new WebGLRenderTarget(PY_RES, PY_RES, { minFilter: NearestFilter, magFilter: NearestFilter, depthBuffer: true });
    rt.depthTexture = new DepthTexture(PY_RES, PY_RES);
    rt.depthTexture.minFilter = rt.depthTexture.magFilter = NearestFilter;
    return rt;
  };
  const pyRT = makeMap(), pyRTN = makeMap();
  U.uPyMap.value = pyRT.depthTexture;
  U.uPyMapN.value = pyRTN.depthTexture;
  const pyCam = new OrthographicCamera(-1, 1, 1, -1, 1, 3000);
  const pyScene = new Scene(), pySceneN = new Scene();
  const pyShadowMat = new ShaderMaterial({
    uniforms: U,
    vertexShader: /* glsl */ `
      ${PY_SHAPE_GLSL}
      uniform vec3 uSunDir;
      uniform vec4 uPyC;
      varying float vD;
      void main() {
        vec3 wp = pyWorld(pyShape(position) * aPyDim.xyz);
        vD = dot(uSunDir, uPyC.xyz - wp);
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying float vD;
      void main() {
        gl_FragColor = vec4(1.0);
      }
    `,
  });
  const pyShadowMesh = new InstancedMesh(pyGeo, pyShadowMat, PY_MAX);
  const pyShadowMeshN = new InstancedMesh(pyGeo, pyShadowMat, PY_MAX);
  pyShadowMesh.frustumCulled = pyShadowMeshN.frustumCulled = false;
  pyScene.add(pyShadowMesh);
  pySceneN.add(pyShadowMeshN);
  // Terrain casts into the maps too, with the same vertex shader as the visible terrain: both finer grids into the
  // outer map, the finest into the near one
  const duneDepthMat = new ShaderMaterial({ uniforms: U, vertexShader: duneMat.vertexShader, fragmentShader: "void main() { gl_FragColor = vec4(0.0); }" });
  // Casters reach well beyond the area a map covers when the sun is low: the near map takes the two finer grids, the
  // outer map all three, so no dune toward the sun is cut out of either
  for (const [sc, n] of [[pySceneN, 2], [pyScene, 3]]) {
    for (let i = 0; i < n; i++) {
      const m = new Mesh(lodMeshes[i].geometry, duneDepthMat);
      m.frustumCulled = false;
      sc.add(m);
    }
  }
  const _corner = new Vector3();
  const _prevClear = new Color();
  // Sun-view box around [x +- halfX, z from zNear to zFar] relative to the camera. Its size is fixed for a given sun, and
  // its centre snaps to whole texels of a grid that moves with the sand, so shadow edges hold still as the camera flies.
  const _f = new Vector3(), _r = new Vector3(), _u = new Vector3(), _a = new Vector3();
  function renderMap(renderer, camPos, travel, rt, sc, halfX, zNear, zFar, vp, size) {
    _f.copy(U.uSunDir.value).negate();
    _r.set(0, 1, 0).cross(_f).normalize().negate();
    _u.crossVectors(_r, _f);
    let hw = 0, hh = 0;
    for (let k = 0; k < 8; k++) {
      _corner.set(k & 1 ? halfX : -halfX, k & 2 ? 80 : -60, (k & 4 ? zNear : zFar) - (zNear + zFar) * 0.5);
      hw = Math.max(hw, Math.abs(_corner.dot(_r)));
      hh = Math.max(hh, Math.abs(_corner.dot(_u)));
    }
    const tx = (2 * hw) / PY_RES, ty = (2 * hh) / PY_RES;
    // Centre in sand coordinates, snapped across the sun direction, then back into the scene
    _a.set(camPos.x, 30, camPos.z + (zNear + zFar) * 0.5 - travel);
    const ax = Math.floor(_a.dot(_r) / tx) * tx, ay = Math.floor(_a.dot(_u) / ty) * ty, az = _a.dot(_f);
    _a.copy(_r).multiplyScalar(ax).addScaledVector(_u, ay).addScaledVector(_f, az);
    _a.z += travel;
    pyCam.position.copy(_a).addScaledVector(_f, -1200);
    pyCam.up.copy(_u);
    pyCam.lookAt(_a);
    pyCam.left = -hw; pyCam.right = hw; pyCam.bottom = -hh; pyCam.top = hh;
    pyCam.updateMatrixWorld();
    pyCam.updateProjectionMatrix();
    vp.multiplyMatrices(pyCam.projectionMatrix, pyCam.matrixWorldInverse);
    size.set(2 * hw, 2 * hh, pyCam.far - pyCam.near);
    renderer.setRenderTarget(rt);
    renderer.clear(true, true, false);
    renderer.render(sc, pyCam);
  }
  function renderPylonShadows(renderer, camPos, travel) {
    pyShadowMesh.count = pyShadowMeshN.count = obMesh.visible ? obMesh.count : 0;
    const prev = renderer.getRenderTarget();
    renderer.getClearColor(_prevClear);
    const prevA = renderer.getClearAlpha();
    renderer.setClearColor(0x000000, 0);
    U.uEye.value.set(camPos.x, camPos.y, camPos.z, 1.2);
    renderMap(renderer, camPos, travel, pyRT, pyScene, SM_HALFX, 40, -SM_FAR, U.uPyVP.value, U.uPyS.value);
    U.uEye.value.w = 0.4;
    renderMap(renderer, camPos, travel, pyRTN, pySceneN, SMN_HALFX, 30, -SMN_FAR, U.uPyVPN.value, U.uPySN.value);
    U.uEye.value.w = 0;
    U.uPyC.value.w = 1;
    renderer.setRenderTarget(prev);
    renderer.setClearColor(_prevClear, prevA);
  }

  // 4. Spindrift: a translucent sheet streaming downwind off each sharp brink, rising slightly as it thins
  const PL = { cell: LOW_END ? 6 : 3, halfX: 520, zMin: -760, zMax: 30 };
  const plumeMat = new ShaderMaterial({
    uniforms: U,
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */ `
      uniform float uTravel;
      uniform vec2 uOrigin;
      uniform vec4 uPlume;
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying vec3 vPl;
      ${NOISE_GLSL}
      ${DUNE_GLSL}

      void main() {
        vec3 p = position;
        p.z += mod(uTravel, ${PL.cell.toFixed(1)});
        vec2 wuv = vec2(p.x, p.z - uTravel) + uOrigin;
        float h = duneH(wuv, p.x);
        float len = uPlume.y * gBrink.z;
        float a = gBrink.x / max(len, 1e-3);
        // Sheet leaves the brink at crest height; vertices away from it (and across the cell wrap) flag their triangles off
        bool on = gBrink.z > 0.5 && gBrink.x > ${(-PL.cell * 1.5).toFixed(1)} && a < 1.8;
        // Rise varies across the wind so the sheet reads as a loose veil
        float rise = uPlume.z * (0.5 + 1.0 * vnoise2(vec2(dot(wuv, vec2(-uRidge.y, uRidge.x)) * 0.09, 2.7)));
        // Starts just under the crest (the depth test attaches it), lifts steeply, then streams nearly level
        float dl = max(gBrink.x, 0.0);
        p.y = on ? h + gBrink.y - 0.6 + 0.12 * uD0.y * gBrink.z * (1.0 - exp(-dl / (len * 0.25))) + dl * rise : h - 3.0;
        vPl = vec3(a, gBrink.z, on ? 1.0 : 0.0);
        vWuv = wuv;
        vWorldPos = p;
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uSand;
      uniform vec2 uRipDir;
      uniform vec4 uPlume;
      uniform vec4 uD0;
      uniform vec2 uRidge;
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying vec3 vPl;
      ${NOISE_GLSL}
      ${ATMOS_GLSL}

      void main() {
        float a = vPl.x;
        if (a <= 0.0 || vPl.z < 0.999) discard;
        vec3 toP = vWorldPos - cameraPosition;
        float tHit = length(toP);
        vec3 rd = toP / tHit;
        // Wind-aligned streaks drifting downwind, gusts flaring along the crest
        float al = dot(vWuv, uRipDir), ac = dot(vWuv, vec2(-uRipDir.y, uRipDir.x));
        float tw = uTime * uPlume.w;
        float s1 = vnoise2(vec2(ac * 0.3 + al * 0.02, (al - tw) * 0.25));
        float s2 = vnoise2(vec2(ac * 0.8, (al - tw * 1.3) * 0.4) + 3.7);
        float gust = smoothstep(0.3, 0.7, vnoise2(vec2(ac * 0.025, al * 0.004 - uTime * 0.07) + 1.3));
        // Densest right at the brink, thinning downwind
        float prof = smoothstep(0.0, 0.06, a) * exp(-4.5 * a) * (1.0 - smoothstep(0.9, 1.5, a));
        float dens = 1.5 * uPlume.x * prof * smoothstep(0.5, 0.9, vPl.y) * gust * smoothstep(0.15, 0.75, s1) * (0.6 + 0.8 * s2);
        // Thin sheet: gone when seen edge-on (it would read as a line or a cap), and only near enough to resolve
        float sk = 0.48 * uD0.y / uPlume.y * exp(-4.0 * a) + uPlume.z;
        vec3 nS = normalize(vec3(-sk * uRidge.x, 1.0, -sk * uRidge.y));
        float cv = abs(dot(rd, nS));
        dens *= smoothstep(0.08, 0.32, cv) * smoothstep(20.0, 70.0, tHit) * (1.0 - smoothstep(220.0, 420.0, tHit));
        float alpha = 1.0 - exp(-dens / (cv + 0.6));
        if (alpha < 0.003) discard;
        // The sand's own colour; bright only toward the sun (forward scattering), never paler than lit sand otherwise
        float mu = dot(rd, uSunDir);
        float fw = 0.25 + 0.75 * pow(max(mu, 0.0), 6.0);
        vec3 tint = mix(uSand, vec3(dot(uSand, vec3(0.3, 0.55, 0.15))), 0.3);
        vec3 col = tint * (uSunCol * (0.4 + 0.6 * fw) + uAmb);
        gl_FragColor = vec4(applyAir(col, rd, tHit), min(alpha, 0.4));
      }
    `,
  });
  const plumeGeo = new PlaneGeometry(PL.halfX * 2, PL.zMax - PL.zMin, Math.round((PL.halfX * 2) / PL.cell), Math.round((PL.zMax - PL.zMin) / PL.cell));
  plumeGeo.rotateX(-Math.PI / 2);
  plumeGeo.translate(0, 0, (PL.zMax + PL.zMin) / 2);
  const plume = new Mesh(plumeGeo, plumeMat);
  plume.frustumCulled = false;
  plume.renderOrder = 6;
  scene.add(plume);

  // Monolith layout per variation
  const pys = [];
  let zBase = 0;
  let rebase = true;

  return {
    name: "dunes",
    label: "Desert Dunes",
    scene,
    applyVariation({ palette, dist, seed }) {
      const rnd = seed != null;
      const styleIdx = dist.style ?? (rnd ? Math.floor(Math.random() * STYLES.length) : 0);
      const r = [];
      for (let i = 0; i < 9; i++) r.push(rnd ? Math.random() : 0.5);
      const st = STYLES[Math.min(STYLES.length - 1, Math.max(0, styleIdx | 0))];
      const lerp = (a, b, t) => a + (b - a) * t;
      const DEG = Math.PI / 180;

      const el = lerp(st.el[0], st.el[1], r[0]) * DEG;
      const side = r[1] < 0.5 ? -1 : 1;
      const windAz = st.windAz + (r[7] - 0.5) * 2 * st.windJitter;
      let azDeg = st.az ? side * lerp(st.az[0], st.az[1], (r[1] * 2) % 1) : windAz + 180 + side * lerp(st.sunRel[0], st.sunRel[1], (r[1] * 2) % 1);
      azDeg = ((((azDeg + 180) % 360) + 360) % 360) - 180;
      // Never straight behind the camera: front light flattens the dunes
      azDeg = Math.sign(azDeg) * Math.min(Math.abs(azDeg), st.maxAz);
      const az = azDeg * DEG;
      const sunDir = new Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
      // Lower sun: warmer, dimmer
      const warm = 1 - smoothstep(6, 30, el / DEG);
      const sunCol = new Color(...st.sunCol).multiply(new Color(1, 1 - 0.1 * warm, 1 - 0.22 * warm)).multiplyScalar(1 - 0.18 * warm);
      const hazeT = r[4];

      U.uAccent.value.copy(palette.accent);
      U.uSunDir.value.copy(sunDir);
      U.uSunCol.value.copy(sunCol);
      U.uZenith.value.setRGB(...st.zenith);
      U.uHorizon.value.setRGB(...st.horizon);
      U.uAmb.value.setRGB(...st.amb);
      const fogD = lerp(st.fog[0], st.fog[1], hazeT);
      U.uFog.value.set(fogD, 1400, st.mie * (0.7 + 0.6 * hazeT), st.mieG);
      U.uSky.value.set(st.skyK * (1.2 - 0.45 * hazeT), st.mount, st.paleAmt[0] + st.paleAmt[1] * hazeT, 0);
      U.uPale.value.setRGB(...st.pale);

      const ampK = 0.8 + 0.4 * r[2];
      const perK = 0.85 + 0.3 * r[3];
      dune.d0.set(st.period * perK, st.amp * ampK, st.ampVar, st.base);
      dune.d1.set(st.warp, st.warpFreq / perK, st.ampFreq / perK, st.skew);
      dune.d2.set(st.corridor, st.corridorAmp, st.macro * ampK, st.linear);
      dune.d3.set(st.qw, st.pw, st.pl, st.leeTan);
      dune.ridge.set(Math.sin(windAz * DEG), -Math.cos(windAz * DEG));
      // Secondary crests never run along the flight axis (they read as tracks)
      let a2 = (windAz + (r[3] < 0.5 ? -1 : 1) * st.secAngle) * DEG;
      if (!st.linear && Math.abs(Math.sin(a2)) > 0.82) a2 = (windAz - (r[3] < 0.5 ? -1 : 1) * st.secAngle) * DEG;
      dune.ridge2.set(Math.sin(a2), -Math.cos(a2));
      dune.d4.set(st.sec[0] * perK, st.sec[1] * ampK, st.sec[2], st.sec[3]);
      const rip = Math.atan2(dune.ridge.y, dune.ridge.x) + st.ripAngle * DEG;
      U.uRipDir.value.set(Math.cos(rip), Math.sin(rip));
      U.uOrigin.value.set((r[6] - 0.5) * 1600, (r[8] - 0.5) * 1600);

      U.uSand.value.setRGB(...st.sand);
      U.uPan.value.setRGB(...st.pan);
      U.uSurf.value.set(st.panAmt, st.ripScale, st.ripAmt, st.sparkle);
      const blow = lerp(st.blow[0], st.blow[1], hazeT);
      // Spindrift: (density, length per unit A, rise, drift speed); wind strength derived from the seed's draws
      const wind = st.plume[0] + (st.plume[1] - st.plume[0]) * fract(r[2] * 7.31 + r[4] * 3.17);
      U.uPlume.value.set(wind, Math.min(st.amp * ampK * 0.9, 12), 0.07 + 0.09 * fract(r[3] * 5.7), 9 + 6 * wind);
      plume.visible = wind > 0.05;

      // Shadow march long enough for the tallest crest at this sun height
      const tanE = Math.tan(el);
      const maxT = Math.min(520, Math.max(60, (st.amp * ampK * 2.2 + st.macro) / tanE));
      // Taps at a*k^2 + b*k: dense near the surface, still close enough far out to catch thin crests
      const b = 1.0;
      U.uShadow.value.set((maxT - b * SH_STEPS) / (SH_STEPS * SH_STEPS), b, 0.016, blow);

      // Monoliths: a field of tall pylons in every variation unless a distribution turns them off
      pys.length = 0;
      if (dist.megaliths ?? true) {
        let sd = Math.floor(r[5] * 1e6) + 17;
        const rand = () => ((sd = (sd * 16807) % 2147483647) - 1) / 2147483646;
        const n = PY_MAX - Math.floor(rand() * 14);
        for (let i = 0; i < n; i++) {
          const kind = rand();
          const shape = kind < 0.6 ? 0 : kind < 0.82 ? 1 : 2;
          const big = 0.85 + rand() * 0.3;
          let w, h, d;
          if (shape === 0) { w = 5 + rand() * 7; h = 30 + rand() * 50; d = 4.5 + rand() * 5.5; }
          else if (shape === 1) { w = 3.5 + rand() * 4; h = 38 + rand() * 55; d = w * (0.85 + rand() * 0.3); }
          else if (shape === 2) { w = 7 + rand() * 6; h = 18 + rand() * 16; d = 2.4 + rand() * 1.6; }
          else { w = 4.5 + rand() * 6; h = 10 + rand() * 30; d = w * (0.8 + rand() * 0.4); }
          w *= big; h *= big; d *= big;
          const g = rand();
          pys.push({
            x: (i % 2 ? -1 : 1) * (22 + Math.pow(rand(), 0.82) * 92 + w * 0.5),
            z0: -(i / n) * PY_SPAN + (rand() - 0.5) * 16,
            tilt: (rand() - 0.5) * 0.24,
            w, h, d,
            seed: rand() * 100,
            shape,
            glyphs: g < 0.62 ? 0 : g < 0.88 ? 1 : 2,
            gseed: rand() * 50,
            bseed: rand() * 50,
          });
        }
      }
      for (let i = 0; i < PY_MAX; i++) {
        const py = pys[i];
        pyDim.setXYZW(i, py ? py.w : 0, py ? py.h : 0, py ? py.d : 0, py ? py.seed : 0);
        pyVar.setXYZW(i, py ? py.shape : 0, py ? py.glyphs : 0, py ? py.gseed : 0, py ? py.bseed : 0);
      }
      pyDim.needsUpdate = true;
      pyVar.needsUpdate = true;
      obMesh.count = pys.length;
      U.uStoneA.value.setRGB(...st.stone[0]);
      U.uStoneB.value.setRGB(...st.stone[1]);
      obMesh.visible = pys.length > 0;
      rebase = true;
    },
    update(ctx) {
      if (rebase) {
        zBase = ctx.travelZ - (ctx.travelZ % 4096);
        rebase = false;
      }
      const travel = ctx.travelZ - zBase;
      sky.position.copy(ctx.camPos);
      U.uTime.value = ctx.time;
      U.uTravel.value = travel;
      U.uPortalPos.value.copy(ctx.portalPos);
      U.uPortalOpen.value = ctx.portalOpen;

      // Each pylon wraps through the field, sits on the lowest sand under its footprint and sinks a little more
      const o = U.uOrigin.value;
      const near = [];
      for (let i = 0; i < pys.length; i++) {
        const py = pys[i];
        const z = ((((py.z0 + ctx.travelZ + PY_SPAN - 120) % PY_SPAN) + PY_SPAN) % PY_SPAN) - PY_SPAN + 120;
        const wz = z - travel + o.y, wx = py.x + o.x;
        const hx = py.w * 0.5, hz = py.d * 0.5;
        let foot = duneHeight(wx, wz, py.x);
        for (let k = 0; k < 4; k++) {
          const dx = k & 1 ? hx : -hx, dz = k & 2 ? hz : -hz;
          foot = Math.min(foot, duneHeight(wx + dx, wz + dz, py.x + dx));
        }
        foot -= 1.5 + py.h * 0.04;
        pyPos.setXYZW(i, py.x, foot, z, py.tilt);
        const dc = Math.hypot(py.x - ctx.camPos.x, z - ctx.camPos.z);
        if (dc < 80) near.push({ py, z, foot, dc });
      }
      pyPos.needsUpdate = true;
      // Drift list for the heightfield, sorted by sand z
      const mounds = pys.map((py, i) => ({ x: py.x + o.x, z: pyPos.getZ(i) - travel + o.y, hw: py.w * 0.5, hd: py.d * 0.5 }));
      mounds.sort((a, b) => a.z - b.z);
      mounds.forEach((m, i) => U.uMound.value[i].set(m.x, m.z, m.hw, m.hd));
      U.uMoundN.value = mounds.length;
      // Contact darkening around the nearest feet, fading out with distance so none pops
      near.sort((a, b) => a.dc - b.dc);
      const nS = Math.min(near.length, OB_MAX);
      for (let i = 0; i < nS; i++) {
        const { py, z, foot, dc } = near[i];
        const hw = py.w * 0.42, hd = py.d * 0.42;
        U.uObA.value[i].set(py.x, foot, z, 1 - smoothstep(55, 78, dc));
        U.uObB.value[i].set(0, 0, hw, hd);
        U.uObC.value[i].set(1, 0, foot + py.h * 0.96, Math.max(1.5, Math.sqrt(hw * hd) * 1.1));
      }
      U.uObCount.value = nS;
      U.uEye.value.set(ctx.camPos.x, ctx.camPos.y, ctx.camPos.z, 0);
      if (ctx.renderer) renderPylonShadows(ctx.renderer, ctx.camPos, travel);
      else U.uPyC.value.w = 0;
    },
  };
}

// ---------------------------------------------------------------------------
