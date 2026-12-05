// The comb: a light surface-nets mesh whose cells are drawn in the fragment shader (parallax march into a 3D Voronoi
// of sites on the surface), with wax and honey shaded from light through the comb.
import {
  Mesh,
  Group,
  BufferGeometry,
  BufferAttribute,
  NearestFilter,
  ClampToEdgeWrapping,
  Data3DTexture,
  RGBAFormat,
  UnsignedByteType,
  LinearFilter,
  RepeatWrapping,
  Matrix4,
  Matrix3,
  Vector3,
  Color,
} from "three";
import { PipelineMaterial } from "modules/pipeline/PipelineMaterial.js";
import { EXTENT } from "./shapes.js";

function volumeTexture(data, size, filter) {
  const tex = new Data3DTexture(data, size, size, size);
  tex.format = RGBAFormat;
  tex.type = UnsignedByteType;
  tex.minFilter = filter;
  tex.magFilter = filter;
  tex.wrapS = tex.wrapT = tex.wrapR = ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

// 32³ tileable value noise (R) with its gradient (GBA), so the shader reads noise and bumps with one tap each.
function createTileableNoiseTexture() {
  const S = 32;
  const S2 = S * S;
  const S3 = S * S * S;
  const raw = new Float32Array(S3);
  let seed = 0x9e3779b9;
  for (let i = 0; i < S3; i++) {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    raw[i] = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  // One periodic smoothing pass.
  const sm = new Float32Array(S3);
  const idx = (x, y, z) => ((x & 31) + ((y & 31) << 5) + ((z & 31) << 10));
  for (let z = 0; z < S; z++) {
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const c = raw[idx(x, y, z)] * 0.4;
        const n =
          (raw[idx(x - 1, y, z)] + raw[idx(x + 1, y, z)] +
           raw[idx(x, y - 1, z)] + raw[idx(x, y + 1, z)] +
           raw[idx(x, y, z - 1)] + raw[idx(x, y, z + 1)]) * 0.1;
        sm[idx(x, y, z)] = c + n;
      }
    }
  }
  const data = new Uint8Array(S3 * 4);
  for (let z = 0; z < S; z++) {
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const i = idx(x, y, z);
        const gx = sm[idx(x + 1, y, z)] - sm[idx(x - 1, y, z)];
        const gy = sm[idx(x, y + 1, z)] - sm[idx(x, y - 1, z)];
        const gz = sm[idx(x, y, z + 1)] - sm[idx(x, y, z - 1)];
        const o = i * 4;
        data[o] = Math.min(255, Math.max(0, (sm[i] * 255) | 0));
        data[o + 1] = Math.min(255, Math.max(0, ((gx * 1.8 + 0.5) * 255) | 0));
        data[o + 2] = Math.min(255, Math.max(0, ((gy * 1.8 + 0.5) * 255) | 0));
        data[o + 3] = Math.min(255, Math.max(0, ((gz * 1.8 + 0.5) * 255) | 0));
      }
    }
  }
  const tex = new Data3DTexture(data, S, S, S);
  tex.format = RGBAFormat;
  tex.type = UnsignedByteType;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.wrapR = RepeatWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

const fragmentPars = /* glsl */ `
precision highp sampler3D;

uniform sampler3D tVolume;
uniform sampler3D tSites;
uniform sampler3D tNoise;
uniform float uSiteGrid;
uniform float uSiteCellW;
uniform float uSiteSpacing;

uniform mat4 uObjectInverse;
uniform mat3 uObjectRotation;

uniform float uWallThick;
uniform float uHoneyFill;
uniform float uDry;
uniform float uSssStrength;

uniform vec3 uWaxColor;
uniform vec3 uWaxRimColor;
uniform vec3 uHoneyColor;
uniform vec3 uDeepColor;
uniform vec3 uGlowColor;
uniform vec3 uKey;
// A light kept behind the piece from the view, for the light through the wax only.
uniform vec3 uBack;
uniform vec3 uBackDir;

const float HC_EXTENT = ${EXTENT.toFixed(4)};
const float HC_INV = ${(0.5 / EXTENT).toFixed(6)};

float hcSmin(float a, float b, float k) {
  float h = max(k - abs(a - b), 0.0) / k;
  return min(a, b) - h * h * k * 0.25;
}

// Noise value, one tap.
float hcNoiseVal(vec3 p) {
  return textureLod(tNoise, p * 0.03125, 0.0).r;
}

// Wax micro-bump from three octaves of the baked gradient.
vec3 hcWaxBump(vec3 p, vec3 n) {
  float s = 0.03125 / uSiteSpacing;
  vec3 g1 = textureLod(tNoise, p * (4.0 * s), 0.0).gba - 0.5;
  vec3 g2 = textureLod(tNoise, p * (10.5 * s), 0.0).gba - 0.5;
  vec3 g3 = textureLod(tNoise, p * (26.0 * s), 0.0).gba - 0.5;
  vec3 g = g1 + 0.50 * g2 + 0.25 * g3;
  return normalize(n - g * 0.55);
}

vec4 hcSampleVol(vec3 p) {
  return textureLod(tVolume, clamp(p * HC_INV + 0.5, 0.004, 0.996), 0.0);
}

// Dual-lobe Henyey-Greenstein phase function.
float hcPhase(float cosTheta) {
  const float g1 = 0.62;
  const float g2 = -0.22;
  float p1 = (1.0 - g1 * g1) / pow(max(1.0 + g1 * g1 - 2.0 * g1 * cosTheta, 0.08), 1.5);
  float p2 = (1.0 - g2 * g2) / pow(max(1.0 + g2 * g2 - 2.0 * g2 * cosTheta, 0.08), 1.5);
  return (0.62 * p1 + 0.38 * p2) * 0.24;
}

float hcGGX(float ndh, float rough) {
  float a = rough * rough;
  float a2 = a * a;
  float d = ndh * ndh * (a2 - 1.0) + 1.0;
  return a2 / max(3.14159265 * d * d, 1e-5);
}

// How a cell is filled: kind 0 empty, 1 honey, 2 capped. Returns the depth of what the view meets at the cell's
// bottom: the floor, the honey's surface (concave, climbing the walls) or the cap (slightly domed).
// base clusters the honey, so filled cells come in patches.
float hcCellDepth(float hash, float wallDist, float base, float cellDepth, out float kind) {
  float sp = uSiteSpacing;
  float t = (uHoneyFill * 1.25 - 0.12 + (base - 0.5) * 0.7) * smoothstep(0.0, 0.1, uHoneyFill);
  kind = 0.0;
  if (hash >= t) return cellDepth;
  float capT = (uHoneyFill - 0.74) * 2.6 + (base - 0.5) * 0.5;
  if (hash < capT) {
    kind = 2.0;
    return (0.36 - max(wallDist, 0.0) * 0.3) * sp;
  }
  kind = 1.0;
  float level = clamp((t - hash) * 2.4 + 0.3, 0.3, 0.94);
  return min((1.0 - level) * cellDepth + max(wallDist, 0.0) * 0.28 * sp, cellDepth);
}

struct VorSample {
  float wallDist;
  float cellHash;
  float corner;
  vec3 wallNormal;
};

// Nearest three sites in a 3×3×3 lookup: distance to the nearest wall, its normal, corner closeness, cell hash.
// Folds one site (offset r from the point, squared distance d) into the three nearest.
void hcFold(vec3 r, float d, float h, inout vec3 r1, inout vec3 r2, inout vec3 r3, inout float d1, inout float d2, inout float d3, inout float h1) {
  if (d < d1) {
    d3 = d2; r3 = r2;
    d2 = d1; r2 = r1;
    d1 = d;  r1 = r;  h1 = h;
  } else if (d < d2) {
    d3 = d2; r3 = r2;
    d2 = d;  r2 = r;
  } else if (d < d3) {
    d3 = d;  r3 = r;
  }
}

// From the three nearest sites: distance to the nearest wall (filleted at corners), its normal, corner closeness.
VorSample hcFinish(vec3 r1, vec3 r2, vec3 r3, float d2, float d3, float h1) {
  VorSample outV;
  outV.cellHash = h1;
  outV.corner = 0.0;
  outV.wallNormal = vec3(0.0, 1.0, 0.0);
  if (d2 > 1e3) {
    outV.wallDist = 0.0;
    return outV;
  }
  vec3 diff12 = r2 - r1;
  float len12 = max(length(diff12), 1e-5);
  vec3 n12 = -diff12 / len12;
  float e12 = dot(0.5 * (r2 + r1), diff12) / len12;
  float wallDist = e12;
  vec3 wNorm = n12;
  if (d3 < 1e3) {
    vec3 diff13 = r3 - r1;
    float len13 = max(length(diff13), 1e-5);
    vec3 n13 = -diff13 / len13;
    float e13 = dot(0.5 * (r3 + r1), diff13) / len13;
    float fillet = 0.075 * uSiteSpacing;
    wallDist = hcSmin(e12, e13, fillet);
    float blend = clamp(0.5 + 0.5 * (e12 - e13) / max(fillet, 1e-4), 0.0, 1.0);
    wNorm = normalize(mix(n12, n13, blend));
    outV.corner = smoothstep(0.20 * uSiteSpacing, 0.0, abs(e12 - e13));
  }
  outV.wallDist = wallDist / uSiteSpacing;
  outV.wallNormal = wNorm;
  return outV;
}

// Full lookup: the sites in the 3×3×3 cells around the point.
VorSample hcVoronoi(vec3 q) {
  ivec3 base = ivec3(floor((q + HC_EXTENT) / uSiteCellW));
  int iM = int(uSiteGrid + 0.5);
  vec3 r1 = vec3(0.0), r2 = vec3(0.0), r3 = vec3(0.0);
  float d1 = 1e4, d2 = 1e4, d3 = 1e4, h1 = 0.5;
  for (int dz = -1; dz <= 1; dz++)
    for (int dy = -1; dy <= 1; dy++)
      for (int dx = -1; dx <= 1; dx++) {
        ivec3 c = base + ivec3(dx, dy, dz);
        if (any(lessThan(c, ivec3(0))) || any(greaterThanEqual(c, ivec3(iM)))) continue;
        vec4 s = texelFetch(tSites, c, 0);
        if (s.a < 0.002) continue;
        vec3 r = (vec3(c) + s.rgb) * uSiteCellW - HC_EXTENT - q;
        hcFold(r, dot(r, r), s.a, r1, r2, r3, d1, d2, d3, h1);
      }
  return hcFinish(r1, r2, r3, d2, d3, h1);
}

// A march gathers the sites around it once (5×5×5 cells); points within a cell of the centre then search that list.
const int HC_LIST = 24;
vec4 hcList[HC_LIST];
int hcCount = 0;
ivec3 hcCenter = ivec3(-1000);

void hcGather(vec3 q) {
  hcCenter = ivec3(floor((q + HC_EXTENT) / uSiteCellW));
  int iM = int(uSiteGrid + 0.5);
  hcCount = 0;
  for (int dz = -2; dz <= 2; dz++)
    for (int dy = -2; dy <= 2; dy++)
      for (int dx = -2; dx <= 2; dx++) {
        ivec3 c = hcCenter + ivec3(dx, dy, dz);
        if (hcCount >= HC_LIST || any(lessThan(c, ivec3(0))) || any(greaterThanEqual(c, ivec3(iM)))) continue;
        vec4 s = texelFetch(tSites, c, 0);
        if (s.a < 0.002) continue;
        hcList[hcCount] = vec4((vec3(c) + s.rgb) * uSiteCellW - HC_EXTENT, s.a);
        hcCount++;
      }
}

VorSample hcVor(vec3 q) {
  ivec3 d = abs(ivec3(floor((q + HC_EXTENT) / uSiteCellW)) - hcCenter);
  if (max(d.x, max(d.y, d.z)) > 1 || hcCount >= HC_LIST) return hcVoronoi(q);
  vec3 r1 = vec3(0.0), r2 = vec3(0.0), r3 = vec3(0.0);
  float d1 = 1e4, d2 = 1e4, d3 = 1e4, h1 = 0.5;
  for (int i = 0; i < HC_LIST; i++) {
    if (i >= hcCount) break;
    vec3 r = hcList[i].xyz - q;
    hcFold(r, dot(r, r), hcList[i].w, r1, r2, r3, d1, d2, d3, h1);
  }
  return hcFinish(r1, r2, r3, d2, d3, h1);
}

// Optical depth along a ray through the comb volume, at quadratically spaced taps.
float hcOpticalDepth(vec3 p, vec3 dir, int taps, float maxDist) {
  float tau = 0.0;
  float prevD = 0.0;
  for (int i = 1; i <= 4; i++) {
    if (i > taps) break;
    float f = float(i) / float(taps);
    float dist = maxDist * f * f;
    float seg = dist - prevD;
    prevD = dist;
    vec3 uvw = (p + dir * dist) * HC_INV + 0.5;
    if (any(lessThan(uvw, vec3(0.002))) || any(greaterThan(uvw, vec3(0.998)))) break;
    vec4 v = textureLod(tVolume, uvw, 0.0);
    float dens = smoothstep(0.20, 0.74, mix(v.g, v.r, 0.42));
    tau += dens * seg * 2.55;
  }
  return tau;
}
`;

const surfaceGLSL = /* glsl */ `
void surface(inout Surface s) {
#ifdef PIPELINE_COLOR
  vec3 p0 = vObjectPosition;
  vec3 nM = normalize(vObjectNormal);
  vec3 objCam = (uObjectInverse * vec4(cameraPosition, 1.0)).xyz;
  vec3 rd = normalize(p0 - objCam);
  vec3 toLight = normalize(lightDirection * uObjectRotation);
  vec3 toBack = normalize(uBackDir * uObjectRotation);

  float sp = uSiteSpacing;
  float invSp = 1.0 / sp;
  float cellDepth = 1.32 * sp;
  float cosView = max(dot(nM, -rd), 0.14);
  float sinView = sqrt(max(1.0 - cosView * cosView, 0.0025));
  float tMax = min(cellDepth / cosView, 3.2 * sp);

  vec4 vol0 = hcSampleVol(p0);
  float patchN = hcNoiseVal(p0 * 3.1 + vec3(2.4, 1.1, 5.7));
  float baseFill = clamp((patchN - 0.5) * 2.6 + 0.5 + (vol0.b - 0.5) * 0.5, 0.0, 1.0);

  // Parallax march into the cells.
  VorSample vor;
  float localWall = uWallThick;
  float hitT = 0.0;
  float hitDepth = 0.0;
  float hitType = 0.0; // 0 = outer wax rim, 1 = inner hex wall, 2 = honey meniscus, 3 = septum floor, 4 = cap
  float fill = 0.0;

  float t = 0.0;
  float tPrev = 0.0;
  bool found = false;

  for (int i = 0; i < HC_STEPS; i++) {
    vec3 p = p0 + rd * t;
    float depth = max(-dot(p - p0, nM), 0.0);
    vec3 qSurf = p + nM * depth;
    // The surface itself costs one plain lookup; a march past it gathers the sites once.
    if (i == 1) hcGather(p0);
    VorSample vCur;
    if (i == 0) vCur = hcVoronoi(qSurf);
    else vCur = hcVor(qSurf);

    // Rim noise only near the top.
    float rimU = depth < 0.16 * sp ? hcNoiseVal(qSurf * (1.35 * invSp)) * 0.14 * sp : 0.0;
    float rimChamfer = smoothstep(rimU, rimU + 0.12 * sp, depth);
    float wTh = (uWallThick + vCur.corner * 0.024) * mix(0.72, 1.04, rimChamfer);

    float cKind;
    float targetVert = hcCellDepth(vCur.cellHash, vCur.wallDist, baseFill, cellDepth, cKind);

    float dWall = (vCur.wallDist - wTh) * sp;
    float dRimAir = rimU - depth;
    float dWaxSurf = max(dWall, dRimAir);
    float dVert = targetVert - depth;

    if (dWaxSurf <= 0.002 * sp || dVert <= 0.002 * sp) {
      if (i > 0) {
        // Bisection steps refine the hit; the inside end and its lookup are kept, so the hit isn't looked up again.
        float lo = tPrev;
        float hi = t;
        VorSample vHi = vCur;
        for (int b = 0; b < HC_BISECT; b++) {
          float mid = 0.5 * (lo + hi);
          vec3 pm = p0 + rd * mid;
          float dm = max(-dot(pm - p0, nM), 0.0);
          vec3 qm = pm + nM * dm;
          VorSample vm = hcVor(qm);
          float ruM = dm < 0.16 * sp ? hcNoiseVal(qm * (1.35 * invSp)) * 0.14 * sp : 0.0;
          float rcM = smoothstep(ruM, ruM + 0.12 * sp, dm);
          float wTm = (uWallThick + vm.corner * 0.024) * mix(0.72, 1.04, rcM);
          float kM;
          float tvM = hcCellDepth(vm.cellHash, vm.wallDist, baseFill, cellDepth, kM);
          if (max((vm.wallDist - wTm) * sp, ruM - dm) <= 0.0 || dm >= tvM) {
            hi = mid;
            vHi = vm;
          } else {
            lo = mid;
          }
        }
        hitT = hi;
        vec3 pHit0 = p0 + rd * hitT;
        hitDepth = max(-dot(pHit0 - p0, nM), 0.0);
        vec3 qHit = pHit0 + nM * hitDepth;
        vor = vHi;
        float ruH = hitDepth < 0.16 * sp ? hcNoiseVal(qHit * (1.35 * invSp)) * 0.14 * sp : 0.0;
        localWall = (uWallThick + vor.corner * 0.024) * mix(0.72, 1.04, smoothstep(ruH, ruH + 0.12 * sp, hitDepth));
        float hR = hcCellDepth(vor.cellHash, vor.wallDist, baseFill, cellDepth, fill);
        if (fill > 0.5 && hitDepth >= hR - 0.02 * sp && vor.wallDist > localWall * 0.85) {
          hitType = fill > 1.5 ? 4.0 : 2.0;
        } else if (hitDepth >= cellDepth * 0.96 && vor.wallDist > localWall) {
          hitType = 3.0;
        } else if (hitDepth <= ruH + 0.04 * sp && vor.wallDist <= localWall * 1.05) {
          hitType = 0.0;
        } else {
          hitType = 1.0;
        }
      } else {
        // Hit at the surface itself: the first lookup is reused.
        hitT = 0.0;
        hitDepth = 0.0;
        vor = vCur;
        localWall = wTh;
        fill = cKind;
        hitType = 0.0;
      }
      found = true;
      break;
    }

    float tWall = dWall > 0.0 ? dWall / max(sinView, 0.20) : 1e3;
    float tRim = dRimAir > 0.0 ? dRimAir / cosView : 1e3;
    float tVert = max(dVert, 0.0) / cosView;
    float safeT = min(tVert, dWall <= 0.0 ? tRim : tWall);
    float stepT = clamp(safeT * 0.80, 0.004 * sp, 0.26 * sp);

    tPrev = t;
    t += stepT;
    if (t > tMax) break;
  }

  if (!found) {
    hitT = tMax;
    hitDepth = cellDepth;
    hitType = 3.0;
    vec3 pEnd = p0 + rd * hitT;
    vor = hcVor(pEnd + nM * hitDepth);
    localWall = uWallThick + vor.corner * 0.024;
    hcCellDepth(vor.cellHash, vor.wallDist, baseFill, cellDepth, fill);
  }

  vec3 pHit = p0 + rd * hitT;
  float depthNorm = clamp(hitDepth / cellDepth, 0.0, 1.0);

  // Normals.
  vec3 wNorm = vor.wallNormal - nM * dot(vor.wallNormal, nM);
  float wLen = length(wNorm);
  wNorm = wLen > 1e-4 ? wNorm / wLen : nM;

  vec3 nObj = nM;
  float honeyBlend = 0.0;
  if (hitType > 1.5 && hitType < 2.5) {
    honeyBlend = smoothstep(localWall * 0.85, localWall * 1.25, vor.wallDist);
    float menTilt = smoothstep(0.32, 0.04, vor.wallDist) * 0.42;
    nObj = normalize(mix(wNorm, normalize(nM + wNorm * menTilt), honeyBlend));
  } else if (hitType > 0.5 && hitType < 1.5) {
    float rimFillet = smoothstep(0.0, 0.14, depthNorm);
    float botFillet = smoothstep(1.0, 0.84, depthNorm);
    nObj = normalize(mix(nM, wNorm, rimFillet * botFillet * 0.92));
  } else if (hitType > 3.5) {
    // Cap: domed, falling toward the walls.
    nObj = normalize(nM - wNorm * 0.4 * smoothstep(0.4, 0.0, vor.wallDist));
  } else if (hitType < 0.5) {
    float lip = smoothstep(localWall * 0.35, localWall, vor.wallDist) * 0.38;
    nObj = normalize(mix(nM, wNorm, lip));
  }

  vec3 nShaded = honeyBlend < 0.85 ? normalize(mix(hcWaxBump(pHit, nObj), nObj, honeyBlend)) : nObj;
  vec3 nWorld = normalize(uObjectRotation * nShaded);

  // Shading.
  vec4 vol = hcSampleVol(pHit);
  // Analytic occlusion down the cell shaft (on top of the pipeline's AO).
  float shaftOcc = exp(-depthNorm * mix(2.85, 1.5, uDry));
  float cornerOcc = mix(1.0, 0.65, vor.corner * smoothstep(0.05, 0.5, depthNorm));
  float cellOcc = clamp(shaftOcc * cornerOcc, 0.06, 1.0);

  // Optical depth through the comb toward the key and along the view.
  float tauKey  = hcOpticalDepth(pHit - nM * 0.01, toLight, HC_TAU_TAPS, 0.92);
  float tauView = hcOpticalDepth(pHit + rd * 0.02, rd, 2, 0.65);
  float tauBack = hcOpticalDepth(pHit - nM * 0.01, toBack, HC_TAU_TAPS, 0.92);

  vec3 sigmaWax = vec3(0.24, 1.05, 5.10);
  vec3 sigmaHoney = vec3(0.15, 0.82, 5.30);
  vec3 sigma = mix(sigmaWax, sigmaHoney, honeyBlend);

  vec3 transKey  = exp(-tauKey  * sigma * 1.38);
  vec3 transView = exp(-tauView * sigma * 0.90);
  vec3 transBack = exp(-tauBack * sigma * 1.38);

  float phaseKey = hcPhase(dot(rd, toLight));
  float phaseBack = hcPhase(dot(rd, toBack));
  vec3 backLight = transBack * phaseBack * uBack;
  float rimTop = (1.0 - smoothstep(0.0, 0.24, depthNorm)) * smoothstep(localWall * 1.6, 0.0, abs(vor.wallDist));

  // Wax.
  float grain = hcNoiseVal(pHit * (2.5 * invSp)) * 0.14 - 0.07;
  float thickness = clamp(vol.g * 1.4, 0.0, 1.0);
  vec3 waxAlbedo = mix(uWaxRimColor, uWaxColor, smoothstep(0.08, 0.68, thickness));
  waxAlbedo = mix(waxAlbedo, uWaxRimColor * 1.12, rimTop * 0.55);
  waxAlbedo *= (1.0 + grain);
  waxAlbedo = mix(mix(uDeepColor * 0.95, uWaxColor * 0.55, uDry), waxAlbedo, smoothstep(0.06, 0.82, cellOcc));

  // Light through the wax comes from the real lights: the key (uKey, relative to its dry-room colour), dimmed by the
  // comb it crosses, and the room's ambient along the view. It dims and warms with the room.
  vec3 ambient = max(evalSH(envRotation * nWorld), vec3(0.0)) * envIntensity;
  vec3 sssWax = ((transKey * phaseKey * uKey + backLight) * 1.1 + transView * ambient * 0.22) * uSssStrength;
  vec3 sssTint = mix(uHoneyColor, uGlowColor, 0.30 + 0.42 * rimTop);
  vec3 waxEmissive = sssTint * sssWax * (0.32 + 0.65 * rimTop) * (0.25 + 0.75 * cellOcc);

  // Honey: a clear, near-black glossy surface; its colour comes from looking through it at the wax below.
  vec3 honeyAlbedo = uDeepColor * 0.14;
  vec3 honeyEmissive = vec3(0.0);
  if (honeyBlend > 0.01) {
    vec3 rHoney = refract(rd, nShaded, 1.0 / 1.49);
    if (dot(rHoney, rHoney) < 0.01) rHoney = rd;

    // Down the refracted ray to the submerged wall or the cell floor.
    float cosH = max(-dot(rHoney, nM), 0.16);
    float sinH = sqrt(max(1.0 - cosH * cosH, 0.01));
    float remDepth = max(cellDepth - hitDepth, 0.04 * sp);
    float maxHPath = min(remDepth / cosH, 1.65 * sp);
    float hT = 0.02 * sp;
    bool hitSubWall = false;
    VorSample vSub = vor;

    for (int j = 0; j < HC_HONEY_STEPS; j++) {
      vec3 pSub = pHit + rHoney * hT;
      float sDepth = hitDepth + max(-dot(pSub - pHit, nM), 0.0);
      vSub = hcVor(pSub + nM * sDepth);
      float wThSub = uWallThick + vSub.corner * 0.024;
      float dW = (vSub.wallDist - wThSub) * sp;
      if (dW <= 0.002 * sp) {
        hitSubWall = true;
        break;
      }
      if (sDepth >= cellDepth) break;
      float stepH = clamp(min(dW / max(sinH, 0.25), (cellDepth - sDepth) / cosH) * 0.88, 0.03 * sp, 0.42 * sp);
      hT += stepH;
      if (hT >= maxHPath) {
        hT = maxHPath;
        break;
      }
    }

    vec3 pSubEnd = pHit + rHoney * hT;
    float subDepth = clamp(hitDepth + max(-dot(pSubEnd - pHit, nM), 0.0), 0.0, cellDepth);
    float subDepthNorm = subDepth / cellDepth;
    float pathNorm = hT * invSp;

    // The submerged wall or floor.
    vec3 subNorm = hitSubWall
      ? normalize(vSub.wallNormal - nM * dot(vSub.wallNormal, nM) + vec3(1e-5))
      : normalize(nM + vSub.wallNormal * 0.35);
    float subNdl = clamp((dot(subNorm, toLight) + 0.45) / 1.45, 0.0, 1.0);
    float subGrain = hcNoiseVal(pSubEnd * (2.8 * invSp)) * 0.16 - 0.08;
    // Darker deeper down and in corners.
    float subOcc = exp(-subDepthNorm * 2.45) * mix(1.0, 0.62, vSub.corner);
    // Neutral cream: the honey in front gives the colour.
    vec3 subLight = ambient * 0.5 + uKey * transKey * subNdl * 0.7;
    vec3 subWaxCol = mix(vec3(0.04, 0.035, 0.03), vec3(0.85, 0.78, 0.62), subOcc) * subLight;
    subWaxCol *= (1.0 + subGrain);
    if (!hitSubWall) {
      // Light through the honey pooling on the floor.
      float centerGlow = smoothstep(0.06, 0.36, vSub.wallDist);
      subWaxCol += vec3(1.0, 0.9, 0.7) * (uKey * transKey * (0.45 + 0.85 * phaseKey) + uBack * transBack * (0.45 + 0.85 * phaseBack)) * (0.28 + 0.72 * centerGlow) * uSssStrength;
    } else {
      // Light through the thin wall.
      subWaxCol += vec3(1.0, 0.9, 0.7) * (uKey * transKey * (0.35 + 0.65 * phaseKey) + uBack * transBack * (0.35 + 0.65 * phaseBack)) * 0.36 * uSssStrength;
    }


    // About the honey's own colour at a short path, deepening with depth; blue floored, since AgX turns pure orange salmon.
    vec3 sigmaLiquid = -log(max(uHoneyColor, vec3(0.02))) * 1.0;
    vec3 liquidTrans = exp(-sigmaLiquid * (0.5 + pathNorm));

    vec3 sssH = ((transKey * phaseKey * uKey + backLight) * 1.05 + transView * ambient * 0.25) * uSssStrength;
    vec3 inScatter = uHoneyColor * (1.0 - dot(liquidTrans, vec3(0.3333))) * (0.1 + sssH * 0.5);

    honeyEmissive = subWaxCol * liquidTrans * (0.12 + 0.24 * uSssStrength) + inScatter * 0.3;
  }


  // Dry comb: matte, with pale dust settled on the rims and floors. Full comb: rims glazed with honey.
  float waxRough = mix(0.48, 0.84, uDry);
  float dust = smoothstep(0.55, 0.75, hcNoiseVal(pHit * (6.0 * invSp))) * uDry * (0.5 + 0.5 * rimTop + 0.5 * depthNorm);
  waxAlbedo = mix(waxAlbedo, vec3(0.9, 0.86, 0.78), dust * 0.75);
  waxRough = mix(waxRough, 0.95, dust);
  float glaze = smoothstep(0.8, 1.0, uHoneyFill) * rimTop;
  waxRough = mix(waxRough, 0.14, glaze * 0.8);
  waxEmissive *= 1.0 - 0.6 * uDry;
  if (hitType > 3.5) {
    waxAlbedo = mix(uWaxColor, uHoneyColor, 0.3) * (1.0 + grain * 1.6);
    waxRough = 0.6;
    waxEmissive = sssTint * sssWax * 0.55;
  }

  s.normal = nWorld;
  s.albedo = mix(waxAlbedo, honeyAlbedo, honeyBlend);
  s.roughness = mix(waxRough, 0.04, honeyBlend);
  s.specular = mix(mix(0.7, 0.4, uDry), 1.1, honeyBlend);
  s.sheenColor = mix(uWaxRimColor * 0.22, vec3(0.0), honeyBlend);
  s.sheenRoughness = 0.55;
  s.occlusion = mix(cellOcc, mix(cellOcc, 1.0, 0.55), honeyBlend);
  s.emissive = mix(waxEmissive, honeyEmissive, honeyBlend);
#endif
}
`;

class HoneycombMeshRenderer {
  // quality: the pipeline's tier; below high the cell march takes fewer steps.
  constructor({ quality = "high" } = {}) {
    const full = quality === "high" || quality === "capture";
    this.group = new Group();

    const dummyVol = new Data3DTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, 1);
    dummyVol.format = RGBAFormat;
    dummyVol.type = UnsignedByteType;
    dummyVol.minFilter = LinearFilter;
    dummyVol.magFilter = LinearFilter;
    dummyVol.needsUpdate = true;

    const dummySites = new Data3DTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, 1);
    dummySites.needsUpdate = true;

    const noiseTex = createTileableNoiseTexture();

    this.uniforms = {
      tVolume: { value: dummyVol },
      tSites: { value: dummySites },
      tNoise: { value: noiseTex },
      uSiteGrid: { value: 1.0 },
      uSiteCellW: { value: 2.24 },
      uSiteSpacing: { value: 0.062 },
      uObjectInverse: { value: new Matrix4() },
      uObjectRotation: { value: new Matrix3() },
      objectCenter: { value: new Vector3(0, 0.85, 0) },
      objectScale: { value: 1.12 },
      uWallThick: { value: 0.074 },
      uHoneyFill: { value: 0.74 },
      uDry: { value: 0 },
      uSssStrength: { value: 1.18 },
      uGlassCase: { value: 0.0 },
      uWaxColor: { value: new Color("#d8a43b") },
      uWaxRimColor: { value: new Color("#f8e4a0") },
      uHoneyColor: { value: new Color("#f59e08") },
      uDeepColor: { value: new Color("#2a0e01") },
      uGlowColor: { value: new Color("#ffcb36") },
      uKey: { value: new Color(1, 1, 1) },
      uBack: { value: new Color(0, 0, 0) },
      uBackDir: { value: new Vector3(0, 0.4, -1).normalize() },
    };

    this.material = new PipelineMaterial({
      color: 0xffffff,
      roughness: 1.0,
      uniforms: {
        tVolume: this.uniforms.tVolume,
        tSites: this.uniforms.tSites,
        tNoise: this.uniforms.tNoise,
        uSiteGrid: this.uniforms.uSiteGrid,
        uSiteCellW: this.uniforms.uSiteCellW,
        uSiteSpacing: this.uniforms.uSiteSpacing,
        uObjectInverse: this.uniforms.uObjectInverse,
        uObjectRotation: this.uniforms.uObjectRotation,
        uWallThick: this.uniforms.uWallThick,
        uHoneyFill: this.uniforms.uHoneyFill,
        uDry: this.uniforms.uDry,
        uSssStrength: this.uniforms.uSssStrength,
        uWaxColor: this.uniforms.uWaxColor,
        uWaxRimColor: this.uniforms.uWaxRimColor,
        uHoneyColor: this.uniforms.uHoneyColor,
        uDeepColor: this.uniforms.uDeepColor,
        uGlowColor: this.uniforms.uGlowColor,
        uKey: this.uniforms.uKey,
        uBack: this.uniforms.uBack,
        uBackDir: this.uniforms.uBackDir,
      },
      defines: full
        ? { HC_STEPS: 22, HC_BISECT: 2, HC_HONEY_STEPS: 5, HC_TAU_TAPS: 4 }
        : { HC_STEPS: 14, HC_BISECT: 1, HC_HONEY_STEPS: 3, HC_TAU_TAPS: 2 },
      fragmentPars,
      surface: surfaceGLSL,
    });

    this.mesh = null;
    this._rotMat = new Matrix4();
    this._objMat = new Matrix4();
    this._pivotMat = new Matrix4();
    this._scaleVec = new Vector3();
  }

  // Takes a build from the worker: comb mesh, volume and cell sites.
  setBuild({ G, volume, mesh, sites, caseMesh }) {
    this._setCase(caseMesh);
    this.uniforms.tVolume.value.dispose();
    this.uniforms.tVolume.value = volumeTexture(volume, G, LinearFilter);
    this.uniforms.tSites.value.dispose();
    this.uniforms.tSites.value = volumeTexture(sites.data, sites.M, NearestFilter);
    this.uniforms.uSiteGrid.value = sites.M;
    this.uniforms.uSiteCellW.value = sites.cellW;
    this.uniforms.uSiteSpacing.value = sites.spacing;

    const geo = new BufferGeometry();
    geo.setAttribute("position", new BufferAttribute(mesh.position, 3));
    geo.setAttribute("normal", new BufferAttribute(mesh.normal, 3));
    geo.setIndex(new BufferAttribute(mesh.index, 1));
    geo.computeBoundingSphere();
    if (this.mesh) {
      this.mesh.geometry.dispose();
      this.mesh.geometry = geo;
    } else {
      this.mesh = new Mesh(geo, this.material);
      this.group.add(this.mesh);
    }
  }

  // The glass case in the shadow map only: it blocks a fraction of the key, redrawn each frame and denoised, so its
  // shadow is partial and exactly as soft as the rest. Invisible everywhere else.
  _setCase({ position, normal, index }) {
    const geo = new BufferGeometry();
    geo.setAttribute("position", new BufferAttribute(position, 3));
    geo.setAttribute("normal", new BufferAttribute(normal, 3));
    geo.setIndex(new BufferAttribute(index, 1));
    geo.computeBoundingSphere();
    if (!this.caseShadow) {
      this.caseShadow = new Mesh(
        geo,
        new PipelineMaterial({
          stochasticShadows: true,
          uniforms: { uGlassCase: this.uniforms.uGlassCase },
          fragmentPars: "uniform float uGlassCase;",
          surface: /* glsl */ `
void surface(inout Surface s) {
#ifdef PIPELINE_SHADOW
  s.alpha = 0.25 * uGlassCase;
#else
  s.alpha = 0.0;
#endif
}
`,
        }),
      );
      this.caseShadow.userData.noWireframe = true;
      this.group.add(this.caseShadow);
    } else {
      this.caseShadow.geometry.dispose();
      this.caseShadow.geometry = geo;
    }
  }

  // Pose: the pivot (object space) sits at position, turned by quaternion q, scaled uniformly.
  setPose(position, q, scale, pivot) {
    this._rotMat.makeRotationFromQuaternion(q);
    this._scaleVec.set(scale, scale, scale);
    this._objMat
      .makeTranslation(position.x, position.y, position.z)
      .multiply(this._rotMat)
      .scale(this._scaleVec)
      .multiply(this._pivotMat.makeTranslation(-pivot.x, -pivot.y, -pivot.z));
    this.group.matrixAutoUpdate = false;
    this.group.matrix.copy(this._objMat);
    this.group.updateMatrixWorld(true);
    this.uniforms.objectCenter.value.setFromMatrixPosition(this._objMat);
    this.uniforms.objectScale.value = scale;
    if (this.caseShadow) this.caseShadow.visible = this.uniforms.uGlassCase.value > 0.001;
    this.uniforms.uObjectInverse.value.copy(this._objMat).invert();
    this.uniforms.uObjectRotation.value.setFromMatrix4(this._rotMat);
  }

}

export { HoneycombMeshRenderer };
