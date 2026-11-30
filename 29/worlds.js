import {
  Scene,
  Mesh,
  InstancedMesh,
  ShaderMaterial,
  SphereGeometry,
  PlaneGeometry,
  IcosahedronGeometry,
  BoxGeometry,
  CylinderGeometry,
  Object3D,
  Vector3,
  Vector4,
  Matrix4,
  PerspectiveCamera,
  WebGLRenderTarget,
  HalfFloatType,
  Color,
  BackSide,
  DoubleSide,
  AdditiveBlending,
  NormalBlending,
  InstancedBufferAttribute,
  DataTexture,
  RGBAFormat,
  RepeatWrapping,
  LinearMipmapLinearFilter,
  LinearFilter,
  NearestFilter,
  Shape,
  ExtrudeGeometry,
} from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { createExtraWorlds } from "./worlds_extra.js";
import { createHalfResSky } from "./halfSky.js";
import { depthLayerUniforms, sceneDistanceGLSL } from "./depthLayer.js";
import { portalClipUniforms, PORTAL_CLIP_GLSL } from "./portal.js";
import { nativeRandom } from "modules/random.js";

// Shared 256x256 tileable hardware-bilinear 2D/3D value-noise LUT (Inigo Quilez single-fetch trick:
// R = noise(x,y), G = noise(x+37, y+17) so vnoise3 does 1 hardware texture2D fetch instead of 8 hash13 ALU calls!)
function createNoiseLUT() {
  const N = 256;
  const grid = new Uint8Array(N * N);
  let s = 133791;
  for (let i = 0; i < N * N; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    grid[i] = (s >>> 24) & 255;
  }
  const data = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const idx = (y * N + x) * 4;
      const x1 = (x + 37) & 255;
      const y1 = (y + 17) & 255;
      const x2 = (x + 73) & 255;
      const y2 = (y + 91) & 255;
      data[idx] = grid[y * N + x];
      data[idx + 1] = grid[y1 * N + x1];
      data[idx + 2] = grid[y2 * N + x2];
      data[idx + 3] = 255;
    }
  }
  const tex = new DataTexture(data, N, N, RGBAFormat);
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

const NOISE_GLSL = /* glsl */ `
uniform sampler2D uNoiseLUT;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float hash13(vec3 p3) {
  p3 = fract(p3 * 0.1031);
  p3 += dot(p3, p3.zyx + 31.32);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 hash33(vec3 p3) {
  p3 = fract(p3 * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yxz + 33.33);
  return fract((p3.xxy + p3.yxx) * p3.zyx);
}

float vnoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float vnoise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  vec2 uv = (i.xy + vec2(37.0, 17.0) * i.z) + f.xy;
  vec2 rg = texture2D(uNoiseLUT, (uv + 0.5) / 256.0).rg;
  return mix(rg.r, rg.g, f.z);
}

float fbm2(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 4; i++) {
    v += a * vnoise2(p);
    p = rot * p * 2.03 + vec2(17.1, 31.7);
    a *= 0.5;
  }
  return v;
}

float fbm3(vec3 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * vnoise3(p);
    p = p * 2.02 + vec3(13.7, 29.1, 7.3);
    a *= 0.5;
  }
  return v;
}

float worley3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  float minD = 8.0;
  for (int z = -1; z <= 1; z++) {
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        vec3 n = vec3(float(x), float(y), float(z));
        vec3 r = n + hash33(i + n) - f;
        minD = min(minD, dot(r, r));
      }
    }
  }
  return sqrt(minD);
}
// Smooth circular pinpoint stars (no blocky voxel squares)
float starLayer(vec3 d, float scale, float threshold, float time) {
  vec3 p = d * scale;
  vec3 cell = floor(p);
  vec3 f = fract(p) - 0.5;
  vec3 h = hash33(cell);
  if (h.x < threshold) return 0.0;
  vec3 offset = (h - 0.5) * 0.55;
  float dist = length(f - offset);
  float twinkle = 0.72 + 0.28 * sin(time * 2.8 + h.y * 120.0);
  float bright = (h.x - threshold) / (1.0 - threshold);
  return exp(-dist * dist * 65.0) * bright * bright * twinkle;
}
`;

function createStreakField({
  count = 400,
  zMin = -360,
  zMax = 24,
  rMin = 2.2,
  rMax = 26,
  yOffset = 0,
  yScale = 1,
  baseLength = 4.2,
  baseWidth = 0.14,
  goldRatio = 0.72,
  speedScale = 1.0,
}) {
  const geo = new PlaneGeometry(1, 1);
  const mesh = new InstancedMesh(geo, null, count);
  mesh.frustumCulled = false;

  const offsets = new Float32Array(count * 3);
  const seeds = new Float32Array(count * 4);
  const dummy = new Object3D();

  for (let i = 0; i < count; i++) {
    const angle = Math.random() * Math.PI * 2;
    const rad = rMin + Math.pow(Math.random(), 0.7) * (rMax - rMin);
    offsets[i * 3] = Math.cos(angle) * rad;
    offsets[i * 3 + 1] = Math.sin(angle) * rad * yScale + yOffset;
    offsets[i * 3 + 2] = zMin + Math.random() * (zMax - zMin);

    seeds[i * 4] = 0.5 + Math.random() * 1.4;
    seeds[i * 4 + 1] = 0.5 + Math.random() * 1.1;
    seeds[i * 4 + 2] = Math.random() < goldRatio ? 1.0 : 0.0;
    seeds[i * 4 + 3] = Math.random() * 6.2831;

    dummy.position.set(0, 0, 0);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  }
  geo.setAttribute("aOffset", new InstancedBufferAttribute(offsets, 3));
  geo.setAttribute("aSeed", new InstancedBufferAttribute(seeds, 4));

  const mat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uBoost: { value: 0 },
      uZMin: { value: zMin },
      uZSpan: { value: zMax - zMin },
      uBaseLen: { value: baseLength },
      uBaseWid: { value: baseWidth },
      uSpeedScale: { value: speedScale },
      uWarmColor: { value: new Color(1.4, 0.72, 0.18) },
      uCoolColor: { value: new Color(0.25, 0.75, 1.0) },
      uPortalPos: { value: new Vector3(0, 0, -90) },
      uPortalOpen: { value: 0 },
      ...portalClipUniforms,
    },
    vertexShader: /* glsl */ `
      ${PORTAL_CLIP_GLSL}
      attribute vec3 aOffset;
      attribute vec4 aSeed;
      uniform float uTime;
      uniform float uTravelZ;
      uniform float uBoost;
      uniform float uZMin;
      uniform float uZSpan;
      uniform float uBaseLen;
      uniform float uBaseWid;
      uniform float uSpeedScale;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      varying vec2 vUv;
      varying float vMix;
      varying float vFade;

      void main() {
        vUv = uv;
        vMix = aSeed.z;

        float z = mod(aOffset.z + uTravelZ * uSpeedScale - uZMin, uZSpan) + uZMin;
        float distNorm = clamp((z - uZMin) / uZSpan, 0.0, 1.0);
        vec2 xy = aOffset.xy;
        float swirl = sin(uTime * 0.7 + aSeed.w) * 0.35;
        xy += vec2(cos(aSeed.w), sin(aSeed.w)) * swirl;
        xy = mix(xy, uPortalPos.xy + xy * 0.45, uPortalOpen * (1.0 - distNorm) * 0.45);

        // Keep streaks at a safe radial distance from the camera & flight corridor
        float tLine = clamp(-z / max(-uPortalPos.z, 25.0), 0.0, 1.0);
        vec2 corridor = mix(cameraPosition.xy, uPortalPos.xy, tLine);
        vec2 rel = xy - corridor;
        float rRel = length(rel);
        float minR = mix(3.2, 1.8, tLine);
        if (rRel < minR) {
          vec2 pushDir = rRel > 0.001 ? (rel / rRel) : vec2(cos(aSeed.w), sin(aSeed.w));
          xy = corridor + pushDir * minR;
        }

        vec3 center = vec3(xy, z);
        vec3 toCam = normalize(cameraPosition - center);
        vec3 dir = vec3(0.0, 0.0, 1.0);
        vec3 side = normalize(cross(toCam, dir) + vec3(0.0001, 0.0001, 0.0));

        float len = uBaseLen * aSeed.x * (1.0 + uBoost * 2.4 + uPortalOpen * 0.7);
        float wid = uBaseWid * aSeed.y * (1.0 + uBoost * 0.25);

        vec3 worldPos = center + side * (position.x * wid) + dir * (position.y * len);

        float farFade = smoothstep(uZMin, uZMin + 95.0, z);
        float nearFade = 1.0 - smoothstep(10.0, 22.0, z);
        vFade = farFade * nearFade * (0.75 + 0.25 * sin(uTime * 3.5 + aSeed.w));
        float clipVis = portalClipVis(center, len, uSpeedScale, uPortalOpen);
        vFade *= clipVis;

        gl_Position = clipVis <= 0.0 ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uWarmColor;
      uniform vec3 uCoolColor;
      varying vec2 vUv;
      varying float vMix;
      varying float vFade;

      void main() {
        vec2 p = vUv * 2.0 - 1.0;
        float core = exp(-p.x * p.x * 7.5) * exp(-p.y * p.y * 3.2);
        if (core < 0.01) discard;
        vec3 col = mix(uCoolColor, uWarmColor, vMix);
        col += vec3(1.0, 0.96, 0.90) * pow(core, 2.2) * 1.1;
        gl_FragColor = vec4(col * core * vFade * 1.35, 1.0);
      }
    `,
  });

  mesh.material = mat;
  return { mesh, material: mat };
}

function buildAsteroidGeometry(seedIndex, widthSegments = 18, heightSegments = 12) {
  const geo = new SphereGeometry(1.0, widthSegments, heightSegments);
  const posAttr = geo.attributes.position;
  const normAttr = geo.attributes.normal;

  let s = (seedIndex + 1) * 9187;
  const rand = () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };

  // Wonkier asymmetric potato / fractured chunk proportions across 5 archetypes
  const axes = [
    [1.48, 0.74, 0.96],
    [0.78, 1.44, 0.72],
    [1.36, 0.68, 1.22],
    [1.08, 0.84, 1.52],
    [1.42, 0.96, 0.66],
  ][seedIndex % 5];

  // Asymmetric rock lobes + bilobed waist pinch
  const lobes = [];
  for (let i = 0; i < 12; i++) {
    const dir = new Vector3(rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1).normalize();
    lobes.push({ dir, freq: 1.4 + rand() * 2.6, amp: (rand() - 0.44) * 0.22, phase: rand() * 6.28 });
  }

  // Random fractured shear planes (carve flat-ish broken rock faces & angular shoulders)
  const planes = [];
  for (let i = 0; i < 5; i++) {
    const dir = new Vector3(rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1).normalize();
    planes.push({ dir, cut: 0.56 + rand() * 0.26, strength: 0.24 + rand() * 0.22 });
  }

  // Multi-scale irregular impact craters: 2-3 huge basins + 5 medium + 12 small clustered craters
  const craters = [];
  const addCrater = (rMin, rMax, dMin, dMax) => {
    const c = new Vector3(rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1).normalize();
    craters.push({
      c,
      r: rMin + rand() * (rMax - rMin),
      depth: dMin + rand() * (dMax - dMin),
      ellip: 0.82 + rand() * 0.36,
    });
  };
  for (let i = 0; i < 3; i++) addCrater(0.46, 0.72, 0.20, 0.32); // huge impact basins
  for (let i = 0; i < 5; i++) addCrater(0.20, 0.34, 0.09, 0.16); // medium craters
  for (let i = 0; i < 12; i++) addCrater(0.08, 0.16, 0.035, 0.075); // small craters

  const bendX = (rand() - 0.5) * 0.36;
  const bendY = (rand() - 0.5) * 0.32;
  const pinch = 0.08 + rand() * 0.16;

  const evalRadius = (nx, ny, nz) => {
    let r = 1.0;
    for (let j = 0; j < lobes.length; j++) {
      const lb = lobes[j];
      const d = nx * lb.dir.x + ny * lb.dir.y + nz * lb.dir.z;
      r += Math.sin(d * lb.freq + lb.phase) * lb.amp;
    }
    // Slight bilobed peanut waist pinch so rocks feel genuinely irregular
    r -= pinch * Math.exp(-nx * nx * 6.5);

    // Soft fractured planar faces (broken angular rock silhouette without sharp polygon creases)
    for (let j = 0; j < planes.length; j++) {
      const pl = planes[j];
      const proj = nx * pl.dir.x + ny * pl.dir.y + nz * pl.dir.z;
      if (proj > pl.cut) {
        const excess = proj - pl.cut;
        r -= (excess * excess) / (excess + 0.18) * pl.strength;
      }
    }

    // Irregular medium rocky ridges
    r += 0.055 * Math.sin(nx * 4.7 + seedIndex) * Math.cos(ny * 4.1 - nz * 3.8);
    r += 0.030 * Math.cos(nz * 7.6 - nx * 6.9 + seedIndex * 2.1);
    r += 0.02 * Math.sin(nx * 13.1 + ny * 7.7 + seedIndex) * Math.sin(nz * 11.3 - nx * 5.2);
    r += 0.011 * Math.sin(ny * 23.0 - nz * 19.0 + seedIndex * 3.0) * Math.cos(nx * 21.0 + nz * 4.0);

    for (let j = 0; j < craters.length; j++) {
      const cr = craters[j];
      const dot = Math.min(1, Math.max(-1, nx * cr.c.x + ny * cr.c.y + nz * cr.c.z));
      const ang = Math.acos(dot);
      // Slight angular wobble so crater rims aren't sterile mathematical circles
      const wob = 1.0 + 0.12 * Math.sin((nx * 7.0 + ny * 9.0 - nz * 6.0) + j * 2.3);
      const effR = cr.r * wob;
      if (ang < effR * 1.38) {
        const u = ang / effR;
        if (u < 1.0) {
          const b = 1.0 - u * u;
          r -= cr.depth * b * b;
        } else {
          const rim = (u - 1.0) / 0.38;
          r += cr.depth * 0.22 * Math.sin(rim * Math.PI);
        }
      }
    }
    return Math.max(0.42, r);
  };

  const v = new Vector3();
  const t1 = new Vector3();
  const t2 = new Vector3();
  const p0 = new Vector3();
  const p1 = new Vector3();
  const p2 = new Vector3();
  const nVec = new Vector3();
  const eps = 0.012;

  const evalPos = (dir, out) => {
    const r = evalRadius(dir.x, dir.y, dir.z);
    let x = dir.x * r * axes[0];
    let y = dir.y * r * axes[1];
    let z = dir.z * r * axes[2];
    // Subtle organic banana/lobe bend
    y += bendY * x * x;
    z += bendX * y * y;
    out.set(x, y, z);
    return out;
  };

  for (let i = 0; i < posAttr.count; i++) {
    v.fromBufferAttribute(posAttr, i).normalize();
    evalPos(v, p0);
    posAttr.setXYZ(i, p0.x, p0.y, p0.z);

    // Orthonormal tangent basis on the sphere for exact smooth analytical normal
    if (Math.abs(v.y) < 0.9) t1.set(-v.z, 0, v.x).normalize();
    else t1.set(1, 0, 0);
    t2.crossVectors(v, t1).normalize();

    p1.copy(v).addScaledVector(t1, eps).normalize();
    evalPos(p1, p1);
    p2.copy(v).addScaledVector(t2, eps).normalize();
    evalPos(p2, p2);

    p1.sub(p0);
    p2.sub(p0);
    nVec.crossVectors(p1, p2).normalize();
    if (nVec.dot(v) < 0) nVec.negate();
    normAttr.setXYZ(i, nVec.x, nVec.y, nVec.z);
  }

  posAttr.needsUpdate = true;
  normAttr.needsUpdate = true;
  return geo;
}

// Reusable colossal broken ancient monoliths / derelict ring arches (single InstancedMesh draw call).
// Camera flies right through the open broken ring centers; usable across Space, Dunes, Water, Peaks, etc.
// Per-segment power state of the derelict rings: dead, failing flicker, slow blink or steady with dropouts
const RING_LIGHT_GLSL = /* glsl */ `
float ringHash(float n) { return fract(sin(n * 12.9898) * 43758.5453); }
// Antialiased line of half-width halfW at distance d; dims instead of flickering once thinner than a pixel
float aaLine(float d, float halfW) {
  float w = fwidth(d) * 1.2 + 1e-5;
  return (1.0 - smoothstep(halfW - w, halfW + w, d)) * clamp(halfW / w, 0.0, 1.0);
}
float ringChevron(float seed) { return step(0.66, fract(sin(seed * 78.233) * 43758.5453)); }
float ringLight(float seed, float t) {
  float h = ringHash(seed);
  if (h < 0.14) return 0.0;
  if (h < 0.36) {
    float f = step(0.42, ringHash(floor(t * 15.0) + seed * 3.1));
    float burst = step(0.45, fract(t * 0.21 + h * 7.0));
    return f * burst;
  }
  if (h < 0.52) return step(0.55, fract(t * 0.5 + h * 11.0));
  return 1.0 - step(0.965, ringHash(floor(t * 9.0) + seed * 1.7)) * 0.85;
}
`;

// Places a point given in segment-local world units (x radial, y along the arc, z along the ring axis) on its ring,
// bending y around the circle so neighbouring segments meet exactly. Returns world position and normal.
const RING_PLACE_GLSL = /* glsl */ `
attribute vec4 aRing;
attribute vec4 aSeg;
attribute vec4 aSize;
uniform float uTime;
uniform float uTravelZ;
uniform float uZMin;
uniform float uZSpan;
uniform float uSegSpan;
mat3 rotX(float a) { float c = cos(a), s = sin(a); return mat3(1,0,0, 0,c,s, 0,-s,c); }
mat3 rotY(float a) { float c = cos(a), s = sin(a); return mat3(c,0,-s, 0,1,0, s,0,c); }
mat3 rotZ(float a) { float c = cos(a), s = sin(a); return mat3(c,s,0, -s,c,0, 0,0,1); }
float ringZ() { return mod(aRing.z + uTravelZ - uZMin, uZSpan) + uZMin; }
// Fades in at the far end and dissolves into the haze like the asteroids
float ringHaze() { float z = ringZ(); return smoothstep(uZMin, uZMin + 130.0, z) * (1.0 - smoothstep(240.0, 650.0, -z) * 0.9); }
float ringAngle() { return aSeg.x + uTime * 0.018 * (fract(aRing.x * 0.37 + aRing.y * 0.11) < 0.5 ? 1.0 : -1.0); }
// Segment box size in world units: radial thickness, arc length, depth
vec3 segmentSize() { return vec3(aSize.x, aRing.w * uSegSpan, aSize.z); }
vec3 ringPlace(vec3 l, vec3 ln, out vec3 wn) {
  float ang = ringAngle();
  float R = aRing.w;
  float a = ang + l.y / R;
  vec3 radialDir = vec3(cos(a), sin(a), 0.0);
  vec3 tanDir = vec3(-sin(a), cos(a), 0.0);
  vec3 p = radialDir * (R + l.x) + vec3(0.0, 0.0, l.z);
  vec3 n = ln.x * radialDir + ln.y * tanDir + vec3(0.0, 0.0, ln.z);
  vec3 c = vec3(cos(ang), sin(ang), 0.0) * R;
  mat3 jt = rotZ(aSeg.w);
  p = c + jt * (p - c);
  mat3 ringRot = rotY(aSeg.z) * rotX(aSeg.y);
  wn = normalize(ringRot * (jt * n));
  return ringRot * p + vec3(aRing.x, aRing.y, ringZ());
}
`;

export function createAncientRingArches({
  ringCount = 5,
  radiusMin = 34,
  radiusMax = 46,
  zMin = -680,
  zMax = 24,
} = {}) {
  const zSpan = zMax - zMin;
  const instances = [];
  const segsPerRing = 40;

  for (let r = 0; r < ringCount; r++) {
    const ringZ = zMin + ((r + 0.35) / ringCount) * zSpan;
    const ringR = radiusMin + Math.random() * (radiusMax - radiusMin);
    const ringOffX = (Math.random() - 0.5) * 22.0;
    const ringOffY = (Math.random() - 0.5) * 14.0;
    const tiltX = (Math.random() - 0.5) * 0.68;
    const tiltY = (Math.random() - 0.5) * 0.72;
    const gapA = Math.random() * Math.PI * 2;
    const gapB = gapA + 2.2 + Math.random() * 1.4;
    const ringSx = 5.0 + Math.random() * 3.0;
    const ringSz = 7.0 + Math.random() * 5.0;

    for (let s = 0; s < segsPerRing; s++) {
      const a = (s / segsPerRing) * Math.PI * 2;
      // Carve 2 jagged shattered gaps in each ring so it reads as an ancient broken megastructure
      const da = Math.abs(Math.atan2(Math.sin(a - gapA), Math.cos(a - gapA)));
      const db = Math.abs(Math.atan2(Math.sin(a - gapB), Math.cos(a - gapB)));
      if (da < 0.58 || db < 0.42) continue;
      // Slightly drift & tilt segments near the broken edges
      const nearBreak = da < 0.92 || db < 0.72 ? 1.0 : 0.0;
      const radialDrift = nearBreak * (Math.random() * 2.4 - 0.4);
      const zDrift = nearBreak * (Math.random() - 0.5) * 3.2;
      const rad = ringR + radialDrift;
      instances.push({
        ringOffX,
        ringOffY,
        ringZ: ringZ + zDrift,
        tiltX,
        tiltY,
        ang: a,
        rad,
        sx: ringSx,
        sy: 0,
        sz: ringSz,
        jTilt: nearBreak * (Math.random() - 0.5) * 0.38,
        seed: r * 17.3 + s * 1.9,
      });
    }
  }

  const count = instances.length;
  // Unit box, bent around the ring in the shader: chamfered long edges and a V seam at both ends
  const geo = new BoxGeometry(1, 1, 1, 2, 10, 2);
  {
    const pa = geo.attributes.position;
    for (let i = 0; i < pa.count; i++) {
      const x = pa.getX(i), y = pa.getY(i), z = pa.getZ(i);
      const bevel = 1.0 - 0.14 * (Math.abs(x) > 0.45 && Math.abs(z) > 0.45 ? 1.0 : 0.0);
      const seam = Math.abs(y) > 0.49 ? 0.9 : 1.0;
      pa.setXYZ(i, x * bevel * seam, y, z * bevel * seam);
    }
    geo.computeVertexNormals();
  }
  const mesh = new InstancedMesh(geo, null, count);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1;

  const aRing = new Float32Array(count * 4); // ringOffX, ringOffY, ringZ, rad
  const aSeg = new Float32Array(count * 4);  // ang, tiltX, tiltY, jTilt
  const aSize = new Float32Array(count * 4); // sx, sy, sz, seed
  const dummy = new Object3D();
  for (let i = 0; i < count; i++) {
    const it = instances[i];
    aRing[i * 4] = it.ringOffX;
    aRing[i * 4 + 1] = it.ringOffY;
    aRing[i * 4 + 2] = it.ringZ;
    aRing[i * 4 + 3] = it.rad;
    aSeg[i * 4] = it.ang;
    aSeg[i * 4 + 1] = it.tiltX;
    aSeg[i * 4 + 2] = it.tiltY;
    aSeg[i * 4 + 3] = it.jTilt;
    aSize[i * 4] = it.sx;
    aSize[i * 4 + 1] = it.sy;
    aSize[i * 4 + 2] = it.sz;
    aSize[i * 4 + 3] = it.seed;
    dummy.position.set(0, 0, 0);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  }
  geo.setAttribute("aRing", new InstancedBufferAttribute(aRing, 4));
  geo.setAttribute("aSeg", new InstancedBufferAttribute(aSeg, 4));
  geo.setAttribute("aSize", new InstancedBufferAttribute(aSize, 4));

  const mat = new ShaderMaterial({
    transparent: true,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uZMin: { value: zMin },
      uZSpan: { value: zSpan },
      uSegSpan: { value: (Math.PI * 2) / segsPerRing },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uBg: { value: new Color(0.008, 0.018, 0.042) },
      uPrimary: { value: new Color(0.05, 0.34, 0.58) },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSecondary: { value: new Color(0.22, 0.72, 0.98) },
    },
    vertexShader: /* glsl */ `
      ${RING_PLACE_GLSL}
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying vec3 vLocalPos;
      flat varying float vSeed;
      varying float vAng;
      varying float vFarAlpha;

      void main() {
        vFarAlpha = ringHaze();
        vec3 size = segmentSize();
        vec3 wn;
        vec3 wp = ringPlace(position * size, normal / size, wn);
        vWorldPos = wp;
        vNormal = wn;
        vLocalPos = position;
        vSeed = aSize.w;
        vAng = ringAngle();
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uBg;
      uniform vec3 uPrimary;
      uniform vec3 uAccent;
      uniform vec3 uSecondary;
      uniform float uCrackedEnable;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying vec3 vLocalPos;
      flat varying float vSeed;
      varying float vAng;
      varying float vFarAlpha;
      ${NOISE_GLSL}
      ${RING_LIGHT_GLSL}

      void main() {
        vec3 baseN = normalize(vNormal);
        // Dither out as segments near the camera, so they never sweep past as flat slabs
        vec3 V = normalize(cameraPosition - vWorldPos);

        // Dark weathered ancient forged titanium-basalt alloy (value-matched to space & asteroids)
        vec3 p = vLocalPos * 2.4;
        float wear = fbm3(p * 3.8 + vec3(vSeed * 0.37));
        float micro = mix(0.5, fbm3(p * 11.5 - vec3(vSeed * 0.19)), 1.0 - smoothstep(60.0, 200.0, length(vWorldPos - cameraPosition)));
        float panelY = aaLine(abs(fract(p.y * 1.2 + 0.5) - 0.5), 0.03);
        float panelX = aaLine(abs(p.x), 0.035);
        float groove = max(panelY, panelX * 0.75) * (1.0 - smoothstep(60.0, 160.0, length(vWorldPos - cameraPosition)));

        // Object-space normal perturbation for carved grooves, metallic grain & micrometeorite pitting
        float eps = 0.025;
        float h0 = wear * 0.55 + micro * 0.25 - groove * 0.45;
        vec3 grad = vec3(
          fbm3((p + vec3(eps, 0.0, 0.0)) * 3.8 + vec3(vSeed * 0.37)) - wear,
          fbm3((p + vec3(0.0, eps, 0.0)) * 3.8 + vec3(vSeed * 0.37)) - wear,
          fbm3((p + vec3(0.0, 0.0, eps)) * 3.8 + vec3(vSeed * 0.37)) - wear
        ) / eps;
        vec3 N = normalize(baseN - (grad - baseN * dot(grad, baseN)) * 0.08);

        // Deep dark gunmetal-obsidian with subtle bronze/slate patina in crevices
        vec3 baseMetal = mix(vec3(0.02, 0.022, 0.028), vec3(0.05, 0.054, 0.064), wear * 0.85 + micro * 0.15);
        baseMetal *= (1.0 - groove * 0.62);

        vec3 sunL = normalize(vec3(0.9, 0.32, -0.12));
        vec3 Hsun = normalize(sunL + V);
        float ndl = max(dot(N, sunL), 0.0);
        float specSun = pow(max(dot(N, Hsun), 0.0), 38.0) * (0.45 + 0.55 * (1.0 - groove));

        vec3 toPortal = uPortalPos - vWorldPos;
        float pDist = length(toPortal);
        vec3 portL = toPortal / max(pDist, 0.001);
        vec3 Hport = normalize(portL + V);
        float ndlPort = max(dot(N, portL), 0.0);
        float specPort = pow(max(dot(N, Hport), 0.0), 28.0);
        float atten = 1.0 / (1.0 + pDist * pDist * 0.00025);
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.6);

        // Dark space diffuse + crisp metallic specular glints + subtle nebula ambient bounce
        vec3 col = baseMetal * (uPrimary * 0.08 + vec3(0.95, 0.93, 0.90) * 0.95 * ndl + uAccent * 0.55 * ndlPort * atten);
        col += vec3(0.55, 0.62, 0.72) * specSun * 0.52;
        col += uAccent * specPort * atten * (0.25 + 0.85 * uPortalOpen);
        col += mix(uPrimary, uSecondary, 0.45) * fresnel * 0.32;

        // Faint spill from the rail strips onto the inner face
        float innerFace = smoothstep(-0.26, -0.44, vLocalPos.x);
        vec3 machCol = mix(uSecondary, uAccent, step(0.5, fract(floor(vSeed * 0.06) * 0.37)));
        col += machCol * innerFace * 0.015 * ringLight(vSeed, uTime);

        gl_FragColor = vec4(col, vFarAlpha);
      }
    `,
  });
  mesh.material = mat;

  // Lights as real geometry (so MSAA smooths them): chevrons on the front face, rail strips on the inner face
  const lightUniforms = {
    uTime: mat.uniforms.uTime,
    uTravelZ: mat.uniforms.uTravelZ,
    uZMin: mat.uniforms.uZMin,
    uZSpan: mat.uniforms.uZSpan,
    uSegSpan: mat.uniforms.uSegSpan,
    uAccent: mat.uniforms.uAccent,
    uSecondary: mat.uniforms.uSecondary,
  };
  const withRingAttributes = (g) => {
    g.setAttribute("aRing", new InstancedBufferAttribute(aRing, 4));
    g.setAttribute("aSeg", new InstancedBufferAttribute(aSeg, 4));
    g.setAttribute("aSize", new InstancedBufferAttribute(aSize, 4));
    return g;
  };
  const makeLightMesh = (geo, material) => {
    const m = new InstancedMesh(withRingAttributes(geo), material, count);
    m.frustumCulled = false;
    m.renderOrder = -0.5;
    for (let i = 0; i < count; i++) m.setMatrixAt(i, dummy.matrix);
    mesh.add(m);
    return m;
  };

  // Chevron: a "<" pointing at the ring's centre, extruded off the front face
  const chev = new Shape();
  chev.moveTo(-0.34, 0.0);
  chev.lineTo(0.1, 0.36);
  chev.lineTo(0.26, 0.36);
  chev.lineTo(-0.12, 0.0);
  chev.lineTo(0.26, -0.36);
  chev.lineTo(0.1, -0.36);
  chev.closePath();
  const chevGeo = new ExtrudeGeometry(chev, { depth: 0.14, bevelEnabled: false });
  makeLightMesh(chevGeo, new ShaderMaterial({
    uniforms: lightUniforms,
    transparent: true,
    vertexShader: /* glsl */ `
      ${RING_PLACE_GLSL}
      flat varying float vSeed;
      varying float vFace;
      varying float vFade;
      float cHash(float n) { return fract(sin(n * 78.233) * 43758.5453); }
      void main() {
        vSeed = aSize.w;
        if (cHash(aSize.w) < 0.66) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
        float s = aSize.x;
        vec3 wn;
        vec3 wp = ringPlace(vec3(position.xy * s, aSize.z * 0.5 + (position.z - 0.05) * s), normal, wn);
        vFace = abs(normal.z);
        vFade = ringHaze();
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      flat varying float vSeed;
      varying float vFace;
      varying float vFade;
      uniform float uTime;
      ${RING_LIGHT_GLSL}
      void main() {
        float on = ringLight(vSeed, uTime);
        vec3 lit = vec3(2.8, 1.0, 0.28) * (1.4 + 1.2 * vFace);
        vec3 col = mix(vec3(0.05, 0.03, 0.02), lit, on);
        gl_FragColor = vec4(col, vFade);
      }
    `,
  }));

  // Rail strips: two thin bars running along the inner face of every segment
  const railA = new BoxGeometry(0.07, 0.96, 0.08, 1, 10, 1);
  railA.translate(-0.5, 0, 0.22);
  const railB = railA.clone();
  railB.translate(0, 0, -0.44);
  const railGeo = mergeGeometries([railA, railB]);
  makeLightMesh(railGeo, new ShaderMaterial({
    uniforms: lightUniforms,
    transparent: true,
    vertexShader: /* glsl */ `
      ${RING_PLACE_GLSL}
      flat varying float vSeed;
      varying float vAng;
      varying float vFade;
      varying float vFacing;
      void main() {
        vSeed = aSize.w;
        vAng = aSeg.x;
        vec3 size = segmentSize();
        vec3 wn;
        vec3 wp = ringPlace(position * size, normal / size, wn);
        vFacing = abs(dot(wn, normalize(cameraPosition - wp)));
        vFade = ringHaze();
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uAccent;
      uniform vec3 uSecondary;
      flat varying float vSeed;
      varying float vAng;
      varying float vFade;
      varying float vFacing;
      ${RING_LIGHT_GLSL}
      void main() {
        float on = ringLight(vSeed, uTime);
        float wave = 0.75 + 0.25 * sin(vAng * 3.0 - uTime * 2.4 + floor(vSeed * 0.06) * 2.0);
        vec3 machCol = mix(uSecondary, uAccent, step(0.5, fract(floor(vSeed * 0.06) * 0.37)));
        // Glowing bar: hot where it faces the camera, deeper colour toward its sides
        vec3 lit = machCol * (1.2 + 1.6 * vFacing) + vec3(0.9) * pow(vFacing, 4.0);
        vec3 col = mix(vec3(0.02), lit, on * wave);
        gl_FragColor = vec4(col, vFade);
      }
    `,
  }));

  // Soft volumetric halo around each lit chevron, always facing the camera
  const haloGeo = new PlaneGeometry(1, 1);
  makeLightMesh(haloGeo, new ShaderMaterial({
    uniforms: lightUniforms,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    vertexShader: /* glsl */ `
      ${RING_PLACE_GLSL}
      varying vec2 vUv;
      flat varying float vSeed;
      varying float vFade;
      float cHash(float n) { return fract(sin(n * 78.233) * 43758.5453); }
      void main() {
        vUv = uv;
        vSeed = aSize.w;
        if (cHash(aSize.w) < 0.66) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
        vec3 wn;
        vec3 center = ringPlace(vec3(-0.04 * aSize.x, 0.0, aSize.z * 0.5 + 0.1 * aSize.x), vec3(0.0, 0.0, 1.0), wn);
        vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
        vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
        float sz = aSize.x * 2.2;
        vec3 wp = center + (camRight * position.x + camUp * position.y) * sz;
        vFade = ringHaze() * smoothstep(8.0, 30.0, length(center - cameraPosition));
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      varying vec2 vUv;
      flat varying float vSeed;
      varying float vFade;
      ${RING_LIGHT_GLSL}
      void main() {
        vec2 p = clamp(vUv, 0.0, 1.0) * 2.0 - 1.0;
        float r2 = dot(p, p);
        float glow = exp(-r2 * 6.0) * smoothstep(1.0, 0.6, r2);
        gl_FragColor = vec4(vec3(2.8, 1.0, 0.28) * glow * ringLight(vSeed, uTime) * vFade * 0.22, 1.0);
      }
    `,
  }));

  return {
    mesh,
    material: mat,
    applyPalette(palette) {
      mat.uniforms.uBg.value.copy(palette.bg);
      mat.uniforms.uPrimary.value.copy(palette.primary);
      mat.uniforms.uAccent.value.copy(palette.accent);
      mat.uniforms.uSecondary.value.copy(palette.secondary);
    },
    update(ctx) {
      mat.uniforms.uTime.value = ctx.time;
      mat.uniforms.uTravelZ.value = ctx.travelZ;
      mat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      mat.uniforms.uPortalOpen.value = ctx.portalOpen;
    },
  };
}

// Reusable orbiting rocky pebbles + soft gravel/icy-dust tails anchored to hero asteroids
export function createHeroDebrisSystem(heroRecords, { pebblesPerHero = 6, tailsPerHero = 10 } = {}) {
  const dummy = new Object3D();

  // 1. Orbiting jagged mini-boulders / moonlets around each hero rock (reuse craggy asteroid mesh, not smooth spheres)
  const pebCount = heroRecords.length * pebblesPerHero;
  const pebGeo = buildAsteroidGeometry(2, 30, 20);
  const pebMesh = new InstancedMesh(pebGeo, null, pebCount);
  pebMesh.frustumCulled = false;
  pebMesh.renderOrder = -1;

  const aParent = new Float32Array(pebCount * 4); // parent x, y, z, scale
  const aOrbit = new Float32Array(pebCount * 4);  // orbitR, phase, speed, tilt
  for (let h = 0; h < heroRecords.length; h++) {
    const hr = heroRecords[h];
    for (let k = 0; k < pebblesPerHero; k++) {
      const idx = h * pebblesPerHero + k;
      aParent[idx * 4] = hr.x;
      aParent[idx * 4 + 1] = hr.y;
      aParent[idx * 4 + 2] = hr.z;
      aParent[idx * 4 + 3] = hr.scale;
      aOrbit[idx * 4] = hr.scale * (1.42 + Math.random() * 0.95);
      aOrbit[idx * 4 + 1] = Math.random() * Math.PI * 2;
      aOrbit[idx * 4 + 2] = (0.28 + Math.random() * 0.45) * (Math.random() < 0.5 ? 1 : -1);
      aOrbit[idx * 4 + 3] = (Math.random() - 0.5) * 1.4;
      dummy.position.set(0, 0, 0);
      dummy.updateMatrix();
      pebMesh.setMatrixAt(idx, dummy.matrix);
    }
  }
  pebGeo.setAttribute("aParent", new InstancedBufferAttribute(aParent, 4));
  pebGeo.setAttribute("aOrbit", new InstancedBufferAttribute(aOrbit, 4));

  const pebMat = new ShaderMaterial({
    transparent: true,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uRockRadius: { value: 1.0 },
      uRockScale: { value: 1.0 },
      uRockSpreadY: { value: 0.85 },
      uPrimary: { value: new Color(0.05, 0.34, 0.58) },
      uBg: { value: new Color(0.008, 0.018, 0.042) },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aParent;
      attribute vec4 aOrbit;
      uniform float uTime;
      uniform float uTravelZ;
      uniform float uRockRadius;
      uniform float uRockScale;
      uniform float uRockSpreadY;
      varying vec3 vNormal;
      varying vec3 vLocalPos;
      varying float vDistZ;
      varying float vSeed;
      varying float vFarAlpha;

      mat3 rotX(float a) { float c = cos(a), s = sin(a); return mat3(1,0,0, 0,c,s, 0,-s,c); }
      mat3 rotY(float a) { float c = cos(a), s = sin(a); return mat3(c,0,-s, 0,1,0, s,0,c); }
      mat3 rotZ(float a) { float c = cos(a), s = sin(a); return mat3(c,s,0, -s,c,0, 0,0,1); }

      void main() {
        float z = mod(aParent.z + uTravelZ + 660.0, 684.0) - 660.0;
        vFarAlpha = smoothstep(-660.0, -540.0, z);
        float pScale = aParent.w * uRockScale;
        vec2 xy = vec2(aParent.x * uRockRadius, aParent.y * uRockRadius * uRockSpreadY);

        // Match parent rock's gradual early corridor clearance
        vec2 rel = xy - cameraPosition.xy;
        float distXY = length(rel);
        float safeR = 6.8 + pScale * 2.15;
        if (distXY < safeR) {
          float clearT = smoothstep(-260.0, -35.0, z);
          vec2 outDir = distXY > 0.001 ? (rel / distXY) : normalize(aParent.xy + vec2(0.01, 0.02));
          xy = mix(xy, cameraPosition.xy + outDir * safeR, clearT);
        }

        float ang = aOrbit.y + uTime * aOrbit.z;
        float orbR = aOrbit.x * uRockScale;
        vec3 orb = vec3(cos(ang) * orbR, sin(ang) * orbR * cos(aOrbit.w), sin(ang) * orbR * sin(aOrbit.w));

        // Per-moonlet unique 3D orientation, slow tumble, and non-uniform aspect ratio
        float s0 = aOrbit.y * 3.7 + aOrbit.w * 5.1;
        mat3 spin = rotZ(s0 + uTime * aOrbit.z * 0.8) * rotY(s0 * 1.7 + uTime * aOrbit.z * 1.1) * rotX(s0 * 2.3 - uTime * 0.45);
        vec3 stretch = vec3(
          0.75 + 0.55 * fract(s0 * 1.13),
          0.70 + 0.60 * fract(s0 * 2.41),
          0.75 + 0.55 * fract(s0 * 3.77)
        );
        float pebSz = 0.14 + 0.24 * fract(aOrbit.y * 3.7);
        vec3 lp = spin * (position * stretch * pebSz);

        vec3 wp = vec3(xy, z) + orb + lp;
        vNormal = normalize(spin * (normal / stretch));
        vLocalPos = position;
        vDistZ = -wp.z;
        vSeed = s0;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uPrimary;
      uniform vec3 uBg;
      varying vec3 vNormal;
      varying vec3 vLocalPos;
      varying float vDistZ;
      varying float vSeed;
      varying float vFarAlpha;
      ${NOISE_GLSL}
      void main() {
        vec3 baseN = normalize(vNormal);
        vec3 lp = vLocalPos * 2.8 + vec3(vSeed * 0.37);
        float macro = fbm3(lp * 2.1);
        float grit = fbm3(lp * 8.0);
        float eps = 0.04;
        vec3 g = vec3(
          fbm3((lp + vec3(eps, 0.0, 0.0)) * 2.1) - macro,
          fbm3((lp + vec3(0.0, eps, 0.0)) * 2.1) - macro,
          fbm3((lp + vec3(0.0, 0.0, eps)) * 2.1) - macro
        ) / eps;
        vec3 N = normalize(baseN - (g - baseN * dot(g, baseN)) * 0.24);

        float rockType = fract(abs(vSeed) * 3.71);
        vec3 darkRock = mix(vec3(0.045, 0.046, 0.050), vec3(0.075, 0.056, 0.044), rockType);
        vec3 lightDust = mix(vec3(0.16, 0.155, 0.15), vec3(0.23, 0.18, 0.14), rockType);
        vec3 albedo = mix(darkRock, lightDust, smoothstep(0.28, 0.78, macro * 0.65 + grit * 0.35));
        albedo *= mix(0.5, 1.35, fract(abs(vSeed) * 7.13));

        vec3 sunL = normalize(vec3(0.9, 0.32, -0.12));
        float ndl = pow(max(dot(N, sunL), 0.0), 0.85);
        vec3 col = albedo * (uPrimary * 0.08 + vec3(1.0, 0.9, 0.78) * 2.0 * ndl);
        float fog = smoothstep(260.0, 620.0, vDistZ);
        gl_FragColor = vec4(mix(col, uBg * 0.4, fog), vFarAlpha);
      }
    `,
  });
  pebMesh.material = pebMat;

  // 2. Soft rocky gravel & sublimating icy dust tails streaming behind each hero asteroid
  const tailCount = heroRecords.length * tailsPerHero;
  const tailGeo = new PlaneGeometry(1, 1);
  const tailMesh = new InstancedMesh(tailGeo, null, tailCount);
  tailMesh.frustumCulled = false;

  const tParent = new Float32Array(tailCount * 4);
  const tMeta = new Float32Array(tailCount * 4); // alongT (0..1), radialOff, ang, icyPick
  for (let h = 0; h < heroRecords.length; h++) {
    const hr = heroRecords[h];
    for (let k = 0; k < tailsPerHero; k++) {
      const idx = h * tailsPerHero + k;
      tParent[idx * 4] = hr.x;
      tParent[idx * 4 + 1] = hr.y;
      tParent[idx * 4 + 2] = hr.z;
      tParent[idx * 4 + 3] = hr.scale;
      tMeta[idx * 4] = (k + Math.random()) / tailsPerHero;
      tMeta[idx * 4 + 1] = (0.22 + Math.random() * 0.65) * hr.scale;
      tMeta[idx * 4 + 2] = Math.random() * Math.PI * 2;
      tMeta[idx * 4 + 3] = Math.random();
      dummy.position.set(0, 0, 0);
      dummy.updateMatrix();
      tailMesh.setMatrixAt(idx, dummy.matrix);
    }
  }
  tailGeo.setAttribute("aParent", new InstancedBufferAttribute(tParent, 4));
  tailGeo.setAttribute("aMeta", new InstancedBufferAttribute(tMeta, 4));

  const tailMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uRockRadius: { value: 1.0 },
      uRockScale: { value: 1.0 },
      uRockSpreadY: { value: 0.85 },
      uSecondary: { value: new Color(0.22, 0.72, 0.98) },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aParent;
      attribute vec4 aMeta;
      uniform float uTime;
      uniform float uTravelZ;
      uniform float uRockRadius;
      uniform float uRockScale;
      uniform float uRockSpreadY;
      varying vec2 vUv;
      varying float vFade;
      varying float vIcy;

      void main() {
        vUv = uv;
        vIcy = aMeta.w;
        float z = mod(aParent.z + uTravelZ + 660.0, 684.0) - 660.0;
        float farAppear = smoothstep(-660.0, -520.0, z);
        float pScale = aParent.w * uRockScale;
        vec2 xy = vec2(aParent.x * uRockRadius, aParent.y * uRockRadius * uRockSpreadY);

        vec2 rel = xy - cameraPosition.xy;
        float distXY = length(rel);
        float safeR = 6.8 + pScale * 2.15;
        if (distXY < safeR) {
          float clearT = smoothstep(-260.0, -35.0, z);
          vec2 outDir = distXY > 0.001 ? (rel / distXY) : normalize(aParent.xy + vec2(0.01, 0.02));
          xy = mix(xy, cameraPosition.xy + outDir * safeR, clearT);
        }

        // Continuously drift backward along the rock's wake (-Z) as fine trailing gravel & icy dust wisps
        float life = fract(aMeta.x + uTime * 0.16);
        float trailZ = z - life * (14.0 + pScale * 3.5);
        float spread = aMeta.y * (0.45 + life * 0.85);
        vec3 center = vec3(xy.x + cos(aMeta.z) * spread, xy.y + sin(aMeta.z) * spread, trailZ);

        // Align ribbon along the -Z wake direction (never vertical camera-up ovals!)
        vec3 toCam = normalize(cameraPosition - center);
        vec3 wakeDir = vec3(0.0, 0.0, -1.0);
        vec3 side = normalize(cross(toCam, wakeDir) + vec3(0.0001, 0.0001, 0.0));
        float wid = (0.06 + 0.08 * aMeta.w) * (0.6 + pScale * 0.08);
        float len = (2.8 + 4.5 * life) * (0.6 + pScale * 0.12);
        vec3 wp = center + side * (position.x * wid) + wakeDir * (position.y * len);

        vFade = farAppear * smoothstep(0.0, 0.15, life) * (1.0 - smoothstep(0.35, 1.0, life))
              * smoothstep(-420.0, -140.0, trailZ) * (1.0 - smoothstep(-10.0, 4.0, trailZ));
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSecondary;
      uniform vec3 uAccent;
      varying vec2 vUv;
      varying float vFade;
      varying float vIcy;
      void main() {
        vec2 p = vUv * 2.0 - 1.0;
        // Delicate razor-thin tapered wake filament + tiny gravel/ice glint at the head
        float line = exp(-p.x * p.x * 16.0) * exp(-p.y * p.y * 3.2);
        float head = exp(-dot(p - vec2(0.0, 0.35), p - vec2(0.0, 0.35)) * 45.0) * 0.8;
        if (line < 0.01) discard;
        vec3 col = mix(vec3(0.75, 0.68, 0.58), mix(uSecondary, vec3(0.78, 0.94, 1.0), 0.7), step(0.45, vIcy));
        gl_FragColor = vec4(col * (line * 0.45 + head) * vFade * 0.42, 1.0);
      }
    `,
  });
  tailMesh.material = tailMat;

  return {
    pebbleMesh: pebMesh,
    tailMesh,
    applyVariation(palette, dist) {
      pebMat.uniforms.uPrimary.value.copy(palette.primary);
      pebMat.uniforms.uBg.value.copy(palette.bg);
      pebMat.uniforms.uRockRadius.value = dist.rockRadius ?? 1.0;
      pebMat.uniforms.uRockScale.value = dist.rockScale ?? 1.0;
      pebMat.uniforms.uRockSpreadY.value = dist.rockSpreadY ?? 0.85;
      tailMat.uniforms.uSecondary.value.copy(palette.secondary);
      tailMat.uniforms.uAccent.value.copy(palette.accent);
      tailMat.uniforms.uRockRadius.value = dist.rockRadius ?? 1.0;
      tailMat.uniforms.uRockScale.value = dist.rockScale ?? 1.0;
      tailMat.uniforms.uRockSpreadY.value = dist.rockSpreadY ?? 0.85;
    },
    update(ctx) {
      pebMat.uniforms.uTime.value = ctx.time;
      pebMat.uniforms.uTravelZ.value = ctx.travelZ;
      tailMat.uniforms.uTime.value = ctx.time;
      tailMat.uniforms.uTravelZ.value = ctx.travelZ;
    },
  };
}

// Reusable single colossal 3D VOLUMETRIC comet: sweeps diagonally across the sky off the main path
// (minimal Z foreshortening) with a 520-unit-long true 3D raymarched volumetric ion+dust tail
// (40 steps, domain-warped 3D billowing turbulence, bow-shock coma, optical self-absorption)
// paired with 600 scattered sparkling ice-crystal & debris motes shedding down its wake.
export function createCometTrails({ sparkCount = 600, zMin = -540, zMax = 60 } = {}) {
  const zSpan = zMax - zMin;

  // 1. Colossal 3D volumetric raymarched comet bounding box (x,y ∈ [-1, 1], z ∈ [0, 1])
  const volGeo = new BoxGeometry(2, 2, 1.1);
  volGeo.translate(0, 0, 0.45);
  const volMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: false,
    side: BackSide,
    blending: NormalBlending,
    premultipliedAlpha: true,
    uniforms: {
      ...depthLayerUniforms,
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uZMin: { value: zMin },
      uZSpan: { value: zSpan },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSecondary: { value: new Color(0.22, 0.72, 0.98) },
      uSeed: { value: 1.0 },
      uWindow: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform float uZMin;
      uniform float uZSpan;
      uniform float uSeed;
      uniform float uWindow;
      varying vec3 vWorldPos;
      varying vec3 vHeadPos;
      varying vec3 vTailDir;
      varying vec3 vRight;
      varying vec3 vUp;
      varying vec3 vDims; // halfW, tailLen, cycleSeed
      varying float vFade;

      void main() {
        // Single colossal comet gliding diagonally across the vista off the main flight path
        float zRaw = uTravelZ * 0.55 + uTime * 9.0 + uSeed * 191.0;
        float cycle = floor(zRaw / uZSpan);
        float z = mod(zRaw, uZSpan) + uZMin;
        float cycSeed = cycle * 7.31 + uSeed;

        float farAppear = smoothstep(uZMin, uZMin + 110.0, z);
        float nearFade = 1.0 - smoothstep(-20.0, 45.0, z);

        // Alternate left-to-right / right-to-left sweeping across upper/lower sky so the 520-unit tail spans the screen!
        float dirSign = mod(cycle, 2.0) < 0.5 ? 1.0 : -1.0;
        float yOff = (fract(sin(cycSeed * 19.1) * 43758.5) - 0.5) * 70.0 + (mod(cycle, 2.0) < 0.5 ? 24.0 : -24.0);
        // Progress 0..1 across its crossing lifetime
        float prog = (z - uZMin) / uZSpan;
        // With uWindow on, only the middle half of the crossing shows, so two comets half a cycle apart alternate
        float windowFade = mix(1.0, smoothstep(0.25, 0.3, prog) * (1.0 - smoothstep(0.7, 0.75, prog)), uWindow);
        float headX = dirSign * (-110.0 + prog * 260.0);
        float headY = yOff - prog * 55.0 * (yOff >= 0.0 ? 1.0 : -1.0);
        vec3 headPos = vec3(headX, headY, z);

        // Mostly transverse diagonal travel vector (low Z foreshortening -> huge dramatic tail!)
        vec3 travelDir = normalize(vec3(dirSign * 0.86, (yOff >= 0.0 ? -0.34 : 0.34), 0.38));
        vec3 tailDir = -travelDir;
        vec3 refUp = vec3(0.0, 1.0, 0.0);
        vec3 right = normalize(cross(tailDir, refUp));
        vec3 up = cross(right, tailDir);

        float halfW = 36.0;
        float tailLen = 520.0;

        vec3 wp = headPos + right * (position.x * halfW) + up * (position.y * halfW) + tailDir * (position.z * tailLen);
        vWorldPos = wp;
        vHeadPos = headPos;
        vTailDir = tailDir;
        vRight = right;
        vUp = up;
        vDims = vec3(halfW, tailLen, cycSeed);
        vFade = farAppear * nearFade * windowFade;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uAccent;
      uniform vec3 uSecondary;
      varying vec3 vWorldPos;
      varying vec3 vHeadPos;
      varying vec3 vTailDir;
      varying vec3 vRight;
      varying vec3 vUp;
      varying vec3 vDims;
      varying float vFade;
      ${NOISE_GLSL}
      ${sceneDistanceGLSL}

      void main() {
        if (vFade < 0.005) discard;
        float halfW = vDims.x;
        float tailLen = vDims.y;
        float seed = vDims.z;

        vec3 rdW = normalize(vWorldPos - cameraPosition);
        vec3 relCam = cameraPosition - vHeadPos;
        vec3 ro = vec3(dot(relCam, vRight) / halfW, dot(relCam, vUp) / halfW, dot(relCam, vTailDir) / tailLen);
        vec3 rd = vec3(dot(rdW, vRight) / halfW, dot(rdW, vUp) / halfW, dot(rdW, vTailDir) / tailLen);

        vec3 inv = 1.0 / (rd + vec3(1e-7));
        vec3 t0 = (vec3(-1.0, -1.0, -0.1) - ro) * inv;
        vec3 t1 = (vec3(1.0, 1.0, 1.0) - ro) * inv;
        vec3 tmin = min(t0, t1);
        vec3 tmax = max(t0, t1);
        float ta = max(max(max(tmin.x, tmin.y), tmin.z), 0.0);
        // March distances are world units along the ray, so stopping at the opaque depth blends rocks into the gas
        float sDist = sceneDistance(rdW);
        float tb = min(min(min(tmax.x, tmax.y), tmax.z), sDist);
        if (tb <= ta) discard;

        const int STEPS = 40;
        float dt = (tb - ta) / float(STEPS);
        ivec2 bp = ivec2(gl_FragCoord.xy) & 1;
        float jitter = float(bp.x * 2 + (bp.x ^ bp.y)) * 0.25 + 0.125;

        vec3 ionCol = mix(vec3(0.18, 0.80, 1.0), uSecondary, 0.40);
        vec3 dustCol = mix(vec3(1.0, 0.86, 0.62), uAccent, 0.25);
        vec3 comaCol = mix(vec3(0.68, 0.94, 1.0), vec3(1.0, 0.97, 0.90), 0.48);

        vec3 accum = vec3(0.0);
        float trans = 1.0;

        for (int i = 0; i < STEPS; i++) {
          float t = ta + (float(i) + jitter) * dt;
          vec3 q = ro + rd * t; // x,y ∈ [-1, 1], z = s ∈ [0, 1]
          float s = q.z;

          // Graceful solar-wind curve separating the curved dust tail from the straighter ion plasma spine
          vec2 xyIon = q.xy;
          vec2 xyDust = q.xy - vec2(0.0, 0.42 * s * s);

          float coneR = 0.08 + pow(max(s - 0.01, 0.0), 0.6) * 0.92;
          float rIon = length(xyIon) / max(coneR * 0.2, 0.035);
          float rDust = length(xyDust) / coneR;
          float lenEnv = smoothstep(0.0, 0.035, s) * smoothstep(1.0, 0.52, s);
          // Fade to zero before the box walls so the wide dust fan never ends in a straight edge
          lenEnv *= smoothstep(1.0, 0.72, max(abs(q.x), abs(q.y)));

          if (min(rIon, rDust) < 1.6 && lenEnv > 0.001) {
            // High-detail 3D domain-warped volumetric plasma & dust turbulence streaming backward
            vec3 np = vec3(xyDust * (3.0 / max(coneR, 0.18)), s * 14.0 - uTime * 1.45) + vec3(seed * 0.23);
            float n1 = fbm3(np);
            vec3 warp = vec3(n1 - 0.5, fbm3(np + vec3(5.1, 2.3, 3.7)) - 0.5, -0.45 * n1);
            float n2 = fbm3(np * 2.25 + warp * 1.65);
            float billows = smoothstep(0.24, 0.84, n1 * 0.48 + n2 * 0.52);
            // Fine curling plasma filaments along the tail
            float wisps = smoothstep(0.35, 0.88, 1.0 - abs(n2 * 2.0 - 1.0));

            // 1. Long razor-bright cyan-blue ion plasma core with striated filaments
            float ionEnv = exp(-rIon * rIon * 2.8) * smoothstep(1.15, 0.45, rIon) * lenEnv * pow(max(1.0 - s, 0.0), 0.85);
            float ionDens = ionEnv * (0.25 + 1.6 * wisps + 0.3 * billows);

            // 2. Wide billowing golden-amber volumetric dust plume fanning out behind the coma
            float dustEnv = exp(-rDust * rDust * 1.5) * smoothstep(1.5, 0.5, rDust) * lenEnv * pow(max(1.0 - s, 0.0), 0.8);
            float dustDens = dustEnv * (0.3 + 0.9 * billows) * 1.3;

            // 3. Blazing 3D nucleus + parabolic bow-shock coma at (0, 0, 0.035)
            vec3 nucDelta = vec3(xyIon * 5.2, (s - 0.035) * 18.0);
            float nucD2 = dot(nucDelta, nucDelta);
            float nucleus = 0.0;
            float comaGlow = exp(-nucD2 * 1.8) * 0.9;

            float totalDens = dustDens + ionDens + comaGlow * 0.35;
            if (totalDens > 0.004) {
              float comaLit = exp(-sqrt(nucD2) * 0.55);
              float dustShade = 0.20 + 0.80 * billows;
              vec3 scatter = dustCol * dustDens * (0.38 + 1.55 * comaLit) * dustShade
                           + ionCol * ionDens * (0.95 + 1.45 * comaLit)
                           + comaCol * comaGlow * 0.95
                           + vec3(1.0, 0.99, 0.96) * nucleus;

              float worldDt = dt * length(rd * vec3(halfW, halfW, tailLen));
              float stepAlpha = 1.0 - exp(-totalDens * worldDt * 0.055);
              accum += trans * scatter * (worldDt * 0.048);
              trans *= (1.0 - stepAlpha * 0.58);
              if (trans < 0.025) break;
            }
          }
        }

        float outAlpha = clamp(1.0 - trans, 0.0, 1.0) * vFade;

        // Head drawn analytically from the ray's closest approach: star-like nucleus, green-cyan coma, parabolic hood
        vec3 toHead = vHeadPos - cameraPosition;
        float tc = max(dot(toHead, rdW), 0.0);
        vec3 off = cameraPosition + rdW * tc - vHeadPos;
        float along = dot(off, vTailDir);
        float perp = length(off - vTailDir * along);
        float r = length(off);
        float hood = exp(-perp * perp / (6.0 + 9.0 * max(along, 0.0))) * smoothstep(-3.0, 1.5, along) * exp(-max(along, 0.0) * 0.045);
        vec3 head = vec3(1.0, 0.98, 0.94) * (exp(-r * r * 0.9) * 9.0 + exp(-r * 0.55) * 0.9)
                  + vec3(0.45, 1.0, 0.8) * exp(-r * 0.22) * 0.4
                  + mix(vec3(0.55, 1.0, 0.85), vec3(1.0, 0.85, 0.55), 0.35) * hood * 1.4;
        head *= vFade * smoothstep(sDist, sDist - 3.0, tc);

        if (outAlpha < 0.004 && dot(head, vec3(1.0)) < 0.01) discard;
        gl_FragColor = vec4(accum * vFade * 1.28 * outAlpha * 0.88 + head, outAlpha * 0.88);
      }
    `,
  });
  const mesh = new Mesh(volGeo, volMat);
  mesh.frustumCulled = false;

  // 2. Scattered sparkling ice-crystal & debris motes shedding down the 520-unit volumetric tail
  const spGeo = new PlaneGeometry(1, 1);
  const spMesh = new InstancedMesh(spGeo, null, sparkCount);
  spMesh.frustumCulled = false;
  const aSpark = new Float32Array(sparkCount * 4); // alongS, radNorm, ang, size
  const aSparkMeta = new Float32Array(sparkCount * 3); // colorMix, driftSpeed, seed
  const dummy = new Object3D();
  for (let i = 0; i < sparkCount; i++) {
    aSpark[i * 4] = Math.pow(Math.random(), 1.35);
    aSpark[i * 4 + 1] = Math.pow(Math.random(), 0.58);
    aSpark[i * 4 + 2] = Math.random() * Math.PI * 2;
    aSpark[i * 4 + 3] = 0.65 + Math.pow(Math.random(), 2.2) * 2.8;
    aSparkMeta[i * 3] = Math.random();
    aSparkMeta[i * 3 + 1] = 0.04 + Math.random() * 0.09;
    aSparkMeta[i * 3 + 2] = Math.random() * 100.0;
    dummy.position.set(0, 0, 0);
    dummy.updateMatrix();
    spMesh.setMatrixAt(i, dummy.matrix);
  }
  spGeo.setAttribute("aSpark", new InstancedBufferAttribute(aSpark, 4));
  spGeo.setAttribute("aSparkMeta", new InstancedBufferAttribute(aSparkMeta, 3));

  const spMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    uniforms: {
      uTime: volMat.uniforms.uTime,
      uTravelZ: volMat.uniforms.uTravelZ,
      uZMin: volMat.uniforms.uZMin,
      uZSpan: volMat.uniforms.uZSpan,
      uAccent: volMat.uniforms.uAccent,
      uSecondary: volMat.uniforms.uSecondary,
      uSeed: volMat.uniforms.uSeed,
      uWindow: volMat.uniforms.uWindow,
    },
    vertexShader: /* glsl */ `
      attribute vec4 aSpark;
      attribute vec3 aSparkMeta;
      uniform float uTime;
      uniform float uTravelZ;
      uniform float uZMin;
      uniform float uZSpan;
      uniform float uSeed;
      uniform float uWindow;
      varying vec2 vUv;
      varying vec3 vMeta;
      varying float vFade;

      void main() {
        vUv = uv;
        vMeta = aSparkMeta;

        float zRaw = uTravelZ * 0.55 + uTime * 9.0 + uSeed * 191.0;
        float cycle = floor(zRaw / uZSpan);
        float z = mod(zRaw, uZSpan) + uZMin;
        float cycSeed = cycle * 7.31 + uSeed;
        float farAppear = smoothstep(uZMin, uZMin + 110.0, z);
        float nearFade = 1.0 - smoothstep(-20.0, 45.0, z);

        float dirSign = mod(cycle, 2.0) < 0.5 ? 1.0 : -1.0;
        float yOff = (fract(sin(cycSeed * 19.1) * 43758.5) - 0.5) * 70.0 + (mod(cycle, 2.0) < 0.5 ? 24.0 : -24.0);
        float prog = (z - uZMin) / uZSpan;
        // With uWindow on, only the middle half of the crossing shows, so two comets half a cycle apart alternate
        float windowFade = mix(1.0, smoothstep(0.25, 0.3, prog) * (1.0 - smoothstep(0.7, 0.75, prog)), uWindow);
        vec3 headPos = vec3(dirSign * (-110.0 + prog * 260.0), yOff - prog * 55.0 * (yOff >= 0.0 ? 1.0 : -1.0), z);
        vec3 travelDir = normalize(vec3(dirSign * 0.86, (yOff >= 0.0 ? -0.34 : 0.34), 0.38));
        vec3 tailDir = -travelDir;
        vec3 right = normalize(cross(tailDir, vec3(0.0, 1.0, 0.0)));
        vec3 up = cross(right, tailDir);

        float s = fract(aSpark.x + uTime * aSparkMeta.y);
        float coneR = (0.11 + pow(max(s - 0.01, 0.0), 0.68) * 0.88) * 36.0;
        float r = aSpark.y * coneR * 1.15;
        float ang = aSpark.z + s * 1.5;
        vec3 center = headPos + right * (cos(ang) * r) + up * (sin(ang) * r + 0.24 * s * s * 36.0) + tailDir * (s * 520.0);

        vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
        vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
        float sz = aSpark.w;
        vec3 wp = center + camRight * (position.x * sz) + camUp * (position.y * sz);

        vFade = farAppear * nearFade * windowFade * smoothstep(0.0, 0.04, s) * pow(max(1.0 - s, 0.0), 1.15);
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uAccent;
      uniform vec3 uSecondary;
      varying vec2 vUv;
      varying vec3 vMeta;
      varying float vFade;
      void main() {
        vec2 p = vUv * 2.0 - 1.0;
        float r2 = dot(p, p);
        if (r2 > 1.0) discard;
        float spark = exp(-r2 * 28.0) * (0.65 + 0.35 * sin(uTime * 5.0 + vMeta.z * 14.0));
        vec3 col = mix(mix(vec3(0.65, 0.92, 1.0), uSecondary, 0.35), mix(vec3(1.0, 0.84, 0.52), uAccent, 0.35), vMeta.x);
        gl_FragColor = vec4(col * spark * vFade * 1.35, 1.0);
      }
    `,
  });
  spMesh.material = spMat;

  return {
    sparkMesh: spMesh,
    mesh,
    material: volMat,
    applyPalette(palette) {
      volMat.uniforms.uAccent.value.copy(palette.accent);
      volMat.uniforms.uSecondary.value.copy(palette.secondary);
      volMat.uniforms.uSeed.value = Math.random() * 50.0;
    },
    update(ctx) {
      volMat.uniforms.uTime.value = ctx.time;
      volMat.uniforms.uTravelZ.value = ctx.travelZ;
    },
  };
}

// ---------------------------------------------------------------------------
// WORLD 1: SPACE (3D SmokeGrid Nebula + Cratered Asteroids + Ancient Rings)
// ---------------------------------------------------------------------------
function createSpaceWorld(nebula) {
  const scene = new Scene();

  const skyGeo = new SphereGeometry(650, 48, 32);
  const skyMat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -90) },
      uPortalOpen: { value: 0 },
      uNebulaTex: { value: nebula.texture },
      uBg: { value: new Color(0.008, 0.018, 0.042) },
      uPrimary: { value: new Color(0.05, 0.34, 0.58) },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uAccentHot: { value: new Color(1.95, 1.55, 1.0) },
      uSecondary: { value: new Color(0.22, 0.72, 0.98) },
      uNebulaScale: { value: 54.0 },
      uNebulaDensityMult: { value: 1.0 },
      uNebulaRot: { value: 0.0 },
      uNebulaOffset: { value: new Vector3(-0.18, 0.10, 0.0) },
      uStarSeed: { value: 1.0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform sampler2D uNebulaTex;
      uniform vec3 uBg;
      uniform vec3 uPrimary;
      uniform vec3 uAccent;
      uniform vec3 uAccentHot;
      uniform vec3 uSecondary;
      uniform float uNebulaScale;
      uniform float uNebulaDensityMult;
      uniform float uNebulaRot;
      uniform vec3 uNebulaOffset;
      uniform float uStarSeed;
      varying vec3 vDir;
      ${NOISE_GLSL}

      // Real astrophotography 2D star layer: rotated, gently domain-warped, and 2-star-per-cell so
      // stars scatter organically with natural doubles, clumps, and gaps (zero mathematical grid regularity).
      vec3 evalCellStar(vec2 f, vec3 h, float threshold, float time, float haloGain) {
        if (h.x < threshold) return vec3(0.0);
        vec2 off = (h.yz - 0.5) * 0.82;
        vec2 delta = f - off;
        float r2 = dot(delta, delta);
        float win = smoothstep(0.50, 0.34, max(abs(f.x), abs(f.y)));
        float u = (h.x - threshold) / (1.0 - threshold);
        float mag = 0.22 + 0.78 * pow(u, 2.8);
        float tw = 0.88 + 0.12 * sin(time * 2.2 + h.y * 110.0);
        float core = exp(-r2 * 1150.0) * 3.8;
        float halo = exp(-r2 * 155.0) * (0.14 + haloGain * pow(u, 3.2)) * win;
        vec3 tint;
        if (h.z < 0.28) {
          tint = mix(vec3(0.28, 0.68, 1.0), vec3(0.68, 0.88, 1.0), h.z / 0.28);
        } else if (h.z < 0.56) {
          tint = mix(vec3(0.86, 0.94, 1.0), vec3(1.0, 0.92, 0.70), (h.z - 0.28) / 0.28);
        } else if (h.z < 0.84) {
          tint = mix(vec3(1.0, 0.82, 0.45), vec3(1.0, 0.56, 0.24), (h.z - 0.56) / 0.28);
        } else {
          tint = mix(vec3(1.0, 0.50, 0.26), vec3(1.0, 0.34, 0.28), (h.z - 0.84) / 0.16);
        }
        vec3 coreCol = mix(tint, vec3(1.0), 0.28);
        return (coreCol * core + tint * halo * 2.6) * mag * tw;
      }

      vec3 astroStarLayer(vec2 uv, float scale, float threshold, float time, float seedOff, float haloGain) {
        // Rotate each layer by an irrational angle and gently warp coordinates so cells never align in rows/columns
        float ang = fract(seedOff * 0.6180339) * 6.2831853;
        float c = cos(ang), s = sin(ang);
        vec2 rUv = mat2(c, -s, s, c) * uv;
        vec2 warp = (vec2(vnoise2(rUv * 3.8 + seedOff), vnoise2(rUv * 3.8 + seedOff + 19.7)) - 0.5) * 0.16;
        vec2 p = (rUv + warp) * scale + seedOff;
        vec2 cell = floor(p);
        vec2 f = fract(p) - 0.5;
        vec3 h1 = hash33(vec3(cell, seedOff));
        vec3 h2 = hash33(vec3(cell + 37.3, seedOff + 91.7));
        return evalCellStar(f, h1, threshold, time, haloGain)
             + evalCellStar(f, h2, mix(threshold, 1.0, 0.38), time, haloGain * 0.7);
      }

      // Cube-face projection so the full-sky 2D starfield has zero pole distortion and zero 3D slice misses
      vec2 dirToCubeUv(vec3 d, out float faceId) {
        vec3 a = abs(d);
        if (a.z >= a.x && a.z >= a.y) {
          faceId = d.z > 0.0 ? 0.0 : 1.0;
          return d.xy / a.z;
        } else if (a.x >= a.y) {
          faceId = d.x > 0.0 ? 2.0 : 3.0;
          return d.zy / a.x;
        } else {
          faceId = d.y > 0.0 ? 4.0 : 5.0;
          return d.xz / a.y;
        }
      }

      void main() {
        vec3 d = normalize(vDir);

        // Deep smoky-black interstellar background + crisp multi-tier astrophotography starfield
        vec3 stars = uBg * 0.05;
        float faceId;
        vec2 cUv = dirToCubeUv(d, faceId);
        // Calm, vast wide-field pinpoint stars (smaller, sparser, randomized per background via uStarSeed)
        float ss = uStarSeed;
        stars += astroStarLayer(cUv, 28.0, 0.93, uTime, 1.3 + faceId * 7.1 + ss, 0.55) * 1.05;
        stars += astroStarLayer(cUv, 56.0, 0.90, uTime, 3.7 + faceId * 7.1 + ss * 1.3, 0.16) * 0.78;
        stars += astroStarLayer(cUv, 102.0, 0.87, uTime, 8.9 + faceId * 7.1 + ss * 1.7, 0.04) * 0.52;
        stars += astroStarLayer(cUv, 165.0, 0.87, uTime, 15.1 + faceId * 7.1 + ss * 2.1, 0.0) * 0.34;

        // Project the pre-rendered 16:9 3D fluid nebula snapshot off-center onto the forward cosmic sky
        vec4 snap = vec4(0.0, 0.0, 0.0, 1.0);
        vec2 nebUv = vec2(-1.0);
        float fwd = -d.z;
        if (fwd > 0.15) {
          vec2 p = d.xy / fwd - uNebulaOffset.xy;
          float tilt = uNebulaRot * 0.22;
          float cA = cos(tilt), sA = sin(tilt);
          p = mat2(cA, -sA, sA, cA) * p;
          vec2 candUv = vec2(p.x / 1.56, p.y / 0.88) * 0.5 + 0.5;
          if (candUv.x > 0.0 && candUv.x < 1.0 && candUv.y > 0.0 && candUv.y < 1.0) {
            nebUv = candUv;
            snap = texture2D(uNebulaTex, nebUv);
            // Fine filament detail the baked grid is too coarse to hold: warped ridges brighten and darken the gas
            vec2 q = nebUv * vec2(1.7778, 1.0) * 9.0 + uStarSeed * 0.07;
            float w1 = fbm2(q + vec2(fbm2(q * 0.5), fbm2(q * 0.5 + 5.2)) * 1.8);
            float ridge = 1.0 - abs(2.0 * fbm2(q * 2.3 + w1 * 1.6) - 1.0);
            float lanes = smoothstep(0.55, 0.85, fbm2(q * 1.3 - w1 * 1.2 + 9.1));
            float detail = mix(0.72, 1.4, pow(ridge, 3.0) * 0.65 + w1 * 0.35) * (1.0 - lanes * 0.45);
            snap.rgb *= detail;
            // Fade out toward the snapshot's borders so the nebula never ends in a straight edge
            vec2 e = smoothstep(vec2(0.0), vec2(0.16), candUv) * smoothstep(vec2(1.0), vec2(0.84), candUv);
            float edgeFade = e.x * e.y;
            snap.rgb *= edgeFade;
            snap.a = mix(1.0, snap.a, edgeFade);
          }
        }

        // Opaque dark-ink dust fingers block background stars; bright ionized regions carry
        // natural pinpoint cluster stars + a few luminous blue-white ionizing reflection stars!
        float nebMax = max(snap.r, max(snap.g, snap.b));
        float darkDust = (1.0 - snap.a) * (1.0 - smoothstep(0.03, 0.14, nebMax));
        float starMask = mix(0.45 + 0.55 * snap.a, 0.04, darkDust);

        float denseCore = smoothstep(0.03, 0.14, nebMax) * (1.0 - darkDust);
        vec3 clusterStars = vec3(0.0);
        vec3 starGasBoost = vec3(0.0);
        if (denseCore > 0.01 && nebUv.x > 0.0) {
          vec2 nUv = nebUv * vec2(1.7778, 1.0);
          // Rich multi-tier pinpoint star clusters across all non-dark nebula regions (skipping dark-ink dust)
          clusterStars += astroStarLayer(nUv, 34.0, 0.62, uTime, 17.2 + ss * 0.7, 0.50) * 1.35;
          clusterStars += astroStarLayer(nUv, 62.0, 0.56, uTime, 21.4 + ss * 0.9, 0.24) * 1.10;
          clusterStars += astroStarLayer(nUv, 105.0, 0.52, uTime, 33.7 + ss * 1.5, 0.08) * 0.88;
          clusterStars += astroStarLayer(nUv, 155.0, 0.54, uTime, 47.1 + ss * 1.9, 0.02) * 0.65;
          // Brilliant ionizing stars with a small, localized area of effect lighting up nearby gas filaments
          vec2 gp = nUv * 10.5 + 4.1 + ss * 0.37;
          vec2 gCell = floor(gp);
          vec2 gF = fract(gp) - 0.5;
          vec3 gh = hash33(vec3(gCell, 41.3 + ss));
          if (gh.x > 0.90) {
            vec2 gOff = (gh.yz - 0.5) * 0.34;
            float gr2 = dot(gF - gOff, gF - gOff);
            float gWin = smoothstep(0.50, 0.24, max(abs(gF.x), abs(gF.y)));
            float gCore = exp(-gr2 * 1100.0) * 4.2;
            float gGlow = exp(-gr2 * 110.0) * 0.55 * gWin;
            float gGasHalo = exp(-gr2 * 38.0) * gWin;
            vec3 gCol = gh.z < 0.55
              ? mix(vec3(0.22, 0.78, 1.0), vec3(0.55, 0.90, 1.0), gh.z / 0.55)
              : mix(vec3(1.0, 0.76, 0.34), vec3(1.0, 0.46, 0.58), (gh.z - 0.55) / 0.45);
            clusterStars += (mix(gCol, vec3(1.0), 0.55) * gCore + gCol * gGlow) * 1.05;
            starGasBoost += snap.rgb * (1.25 * gGasHalo) + gCol * (snap.rgb * 0.55 * gGasHalo);
          }
          clusterStars *= denseCore;
          starGasBoost *= denseCore;
        }

        vec3 col = stars * starMask + snap.rgb * uNebulaDensityMult + starGasBoost + clusterStars;

        vec3 pDir = normalize(uPortalPos);
        float pAlign = max(dot(d, pDir), 0.0);
        col += uAccent * 0.45 * pow(pAlign, 14.0) * (0.12 + 0.85 * uPortalOpen);

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const sky = new Mesh(skyGeo, skyMat);
  scene.add(sky);

  const rockMat = new ShaderMaterial({
    transparent: true,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -90) },
      uPortalOpen: { value: 0 },
      uBg: { value: new Color(0.008, 0.018, 0.042) },
      uPrimary: { value: new Color(0.05, 0.34, 0.58) },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSecondary: { value: new Color(0.22, 0.72, 0.98) },
      uRockRadius: { value: 1.0 },
      uRockScale: { value: 1.0 },
      uRockSpreadY: { value: 0.85 },
      uVortexTwist: { value: 0.0 },
      uCrackedEnable: { value: 1.0 },
    },
    vertexShader: /* glsl */ `
      invariant gl_Position;
      attribute vec4 aRockOffset;
      attribute vec4 aRockSpin;
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uRockRadius;
      uniform float uRockScale;
      uniform float uRockSpreadY;
      uniform float uVortexTwist;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying vec3 vLocalPos;
      varying float vSeed;
      varying float vAng;
      varying float vScale;
      varying float vFarAlpha;

      mat3 axisAngleMat(vec3 axis, float a) {
        float c = cos(a);
        float s = sin(a);
        float t = 1.0 - c;
        return mat3(
          t*axis.x*axis.x + c,        t*axis.x*axis.y - s*axis.z, t*axis.x*axis.z + s*axis.y,
          t*axis.x*axis.y + s*axis.z, t*axis.y*axis.y + c,        t*axis.y*axis.z - s*axis.x,
          t*axis.x*axis.z - s*axis.y, t*axis.y*axis.z + s*axis.x, t*axis.z*axis.z + c
        );
      }

      void main() {
        float z = mod(aRockOffset.z + uTravelZ + 660.0, 684.0) - 660.0;
        // Fade in smoothly at far distance (-660..-540) at full constant size
        vFarAlpha = smoothstep(-660.0, -540.0, z);
        float rScale = aRockOffset.w * uRockScale;
        mat3 rot = axisAngleMat(aRockSpin.xyz, uTime * aRockSpin.w + aRockOffset.x * 0.7);
        vec3 p = rot * (position * rScale);
        vec3 n = rot * normal;

        vec2 xy = vec2(aRockOffset.x * uRockRadius, aRockOffset.y * uRockRadius * uRockSpreadY);

        // Gradual early corridor clearance starting far out (-260 -> -35) so rocks in the collision line
        // drift gently aside long before reaching the camera and glide past with comfortable room
        vec2 rel = xy - cameraPosition.xy;
        float distXY = length(rel);
        float safeR = 6.8 + rScale * 2.15;
        if (distXY < safeR) {
          float clearT = smoothstep(-260.0, -35.0, z);
          vec2 outDir = distXY > 0.001 ? (rel / distXY) : normalize(aRockOffset.xy + vec2(0.01, 0.02));
          vec2 clearedXy = cameraPosition.xy + outDir * safeR;
          xy = mix(xy, clearedXy, clearT);
        }

        vec3 worldPos = p + vec3(xy, z);
        vWorldPos = worldPos;
        vNormal = normalize(n);
        vLocalPos = position;
        vSeed = aRockOffset.x * 1.37 + aRockOffset.y * 0.91;
        vScale = aRockOffset.w;
        gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uBg;
      uniform vec3 uPrimary;
      uniform vec3 uAccent;
      uniform vec3 uSecondary;
      uniform float uCrackedEnable;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying vec3 vLocalPos;
      varying float vSeed;
      varying float vAng;
      varying float vScale;
      varying float vFarAlpha;
      ${NOISE_GLSL}

      // Sparse, irregular, multi-scale impact craters (skips ~60% of cells + varies radius so never looks like a golf ball)
      float sparseCrater(vec3 p, float thresh) {
        vec3 i = floor(p);
        vec3 f = fract(p);
        float cVal = 1.0;
        for (int z = -1; z <= 1; z++) {
          for (int y = -1; y <= 1; y++) {
            for (int x = -1; x <= 1; x++) {
              vec3 n = vec3(float(x), float(y), float(z));
              vec3 h = hash33(i + n);
              if (h.x < thresh) continue;
              vec3 r = n + h - f;
              float rad = 0.18 + 0.36 * fract(h.y * 7.13);
              float d = length(r) / rad;
              if (d < 1.32) {
                float bowl = d < 1.0 ? (1.0 - (1.0 - d * d) * (1.0 - d * d) * 0.85) : (1.0 + 0.14 * sin((d - 1.0) / 0.32 * 3.14159));
                cVal = min(cVal, bowl);
              }
            }
          }
        }
        return cVal;
      }

      // smallW / gritW fade detail out once it is finer than a pixel
      float rockHeight(vec3 p, float smallW, float gritW) {
        vec3 wp = p + vec3(fbm3(p * 1.4), fbm3(p * 1.4 + 7.3), fbm3(p * 1.4 + 13.9)) * 0.32;
        float macro = fbm3(wp * 1.7);
        float bigCraters = sparseCrater(wp * 1.35, 0.62);
        float smallCraters = smallW > 0.01 ? sparseCrater(wp * 4.4 + 5.7, 0.58) : 1.0;
        float grit = gritW > 0.01 ? fbm3(p * 8.2) : 0.5;
        return macro * 0.36 + bigCraters * 0.32 + mix(1.0, smallCraters, smallW) * 0.16 + mix(0.5, grit, gritW) * 0.16;
      }

      void main() {
        vec3 baseN = normalize(vNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);

        // Irregular fractured regolith + clustered big & small craters (no uniform sponge/golf-ball grid)
        vec3 lp = vLocalPos * 2.2 + vec3(vSeed * 0.13);
        vec3 wp = lp + vec3(fbm3(lp * 1.4), fbm3(lp * 1.4 + 7.3), fbm3(lp * 1.4 + 13.9)) * 0.32;
        float macro = fbm3(wp * 1.7);
        float grit = mix(0.5, fbm3(lp * 8.2), 1.0 - smoothstep(0.04, 0.1, length(fwidth(lp))));
        float bigC = sparseCrater(wp * 1.35, 0.62);
        float smallC = sparseCrater(wp * 4.4 + 5.7, 0.58);

        float lodPx = length(fwidth(lp));
        float gritW = 1.0 - smoothstep(0.04, 0.1, lodPx);
        float smallW = 1.0 - smoothstep(0.08, 0.2, lodPx);
        float eps = 0.032;
        // rockHeight(lp, smallW, gritW) from the terms above
        float h0 = macro * 0.36 + bigC * 0.32 + mix(1.0, smallW > 0.01 ? smallC : 1.0, smallW) * 0.16 + (gritW > 0.01 ? grit : 0.5) * 0.16;
        vec3 objGrad = vec3(
          rockHeight(lp + vec3(eps, 0.0, 0.0), smallW, gritW) - h0,
          rockHeight(lp + vec3(0.0, eps, 0.0), smallW, gritW) - h0,
          rockHeight(lp + vec3(0.0, 0.0, eps), smallW, gritW) - h0
        ) / eps;
        vec3 tangGrad = objGrad - baseN * dot(objGrad, baseN);
        vec3 N = normalize(baseN - tangGrad * 0.28);

        // Matte dusty chondrite / basalt / ochre-iron mineral palette
        float rockType = fract(abs(vSeed) * 3.71);
        vec3 darkRock = mix(vec3(0.045, 0.046, 0.050), vec3(0.075, 0.056, 0.044), smoothstep(0.35, 0.85, rockType));
        vec3 lightDust = mix(vec3(0.16, 0.155, 0.15), vec3(0.23, 0.18, 0.14), smoothstep(0.35, 0.85, rockType));
        vec3 albedo = mix(darkRock, lightDust, smoothstep(0.28, 0.78, macro * 0.65 + grit * 0.35));
        albedo *= mix(0.5, 1.35, fract(abs(vSeed) * 7.13));
        // Darken inside crater bowls, slightly brighten dusty ejecta rims
        float cavityAO = clamp(bigC * 0.72 + 0.28, 0.45, 1.12) * clamp(smallC * 0.55 + 0.45, 0.65, 1.08);
        albedo *= cavityAO;

        // Crisp directional starlight/sunlight + subtle warm portal illumination (high-roughness Oren-Nayar style)
        vec3 sunL = normalize(vec3(0.9, 0.32, -0.12));
        vec3 toPortal = uPortalPos - vWorldPos;
        float pDist = length(toPortal);
        vec3 portL = toPortal / max(pDist, 0.001);

        // Pow(ndL, 0.85) approximates dusty lunar/asteroid Oren-Nayar backscatter without plastic sheen
        float ndlSun = pow(max(dot(N, sunL), 0.0), 0.85);
        float ndlPort = pow(max(dot(N, portL), 0.0), 0.85);
        float fresnel = pow(1.0 - max(dot(baseN, V), 0.0), 3.6);

        float atten = 1.0 / (1.0 + pDist * pDist * 0.00028);
        vec3 portLight = uAccent * 0.95 * (0.25 + 1.45 * uPortalOpen) * atten;
        vec3 sunLight = vec3(1.0, 0.9, 0.78) * 2.0;

        // Very dark space shadow side + subtle dusty sky bounce
        vec3 col = albedo * (mix(uPrimary, uSecondary, 0.4) * 0.09 + sunLight * ndlSun + portLight * ndlPort);
        // Delicate dusty grazing rim only (no shiny specular blobs)
        col += uAccent * fresnel * max(dot(baseN, portL), 0.0) * uPortalOpen;
        col += vec3(0.22, 0.3, 0.45) * fresnel * 0.07;

        // Rare cracked hero asteroids (~10% of largest boulders, gated by composition's uCrackedEnable)
        float isCrackedHero = uCrackedEnable * step(3.35, vScale) * step(0.93, fract(abs(vSeed) * 2.17));
        if (isCrackedHero > 0.5) {
          float crackField = fbm3(wp * 1.95 + vec3(vSeed * 0.31));
          float cw = fwidth(crackField) + 1e-5;
          float vein = 1.0 - smoothstep(0.0, 0.068 + cw, abs(crackField - 0.5));
          float veinCore = (1.0 - smoothstep(0.0, 0.020 + cw, abs(crackField - 0.5))) * clamp(0.02 / cw, 0.0, 1.0);
          // Cooled crust: cracks read as dark grooves, with faint embers deep inside that show mostly on the night side
          float patchMask = smoothstep(0.45, 0.72, fbm3(wp * 0.85 - vec3(vSeed * 0.19)));
          float pulse = 0.8 + 0.2 * sin(uTime * 0.7 + vSeed * 5.0 + crackField * 6.0);
          float nightSide = 1.0 - smoothstep(0.0, 0.45, ndlSun);
          col *= 1.0 - vein * patchMask * 0.65;
          col += vec3(1.2, 0.2, 0.03) * veinCore * patchMask * pulse * (0.15 + 0.85 * nightSide) * 0.7;
        }

        float fog = smoothstep(240.0, 650.0, -vWorldPos.z);
        gl_FragColor = vec4(col, vFarAlpha * (1.0 - fog * 0.85));
      }
    `,
  });

  // three's uuids draw from Math.random: build the prepass objects off the seeded stream
  const withNativeRandom = (fn) => {
    const seeded = Math.random;
    Math.random = nativeRandom;
    try {
      return fn();
    } finally {
      Math.random = seeded;
    }
  };
  // Depth-only prepass where rocks are fully opaque, so hidden rock fragments skip the heavy shading
  const rockDepthMat = withNativeRandom(() => new ShaderMaterial({
    transparent: true,
    depthWrite: true,
    colorWrite: false,
    uniforms: rockMat.uniforms,
    vertexShader: rockMat.vertexShader,
    fragmentShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() {
        if (vWorldPos.z < -240.0) discard;
        gl_FragColor = vec4(0.0);
      }
    `,
  }));

  const dummy = new Object3D();
  const heroRecords = [];
  const rockMeshes = [];
  for (let archetype = 0; archetype < 5; archetype++) {
    const count = 130;
    const rockOffsets = new Float32Array(count * 4);
    const rockSpin = new Float32Array(count * 4);

    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      // Wide open 3D belt: rich presence of hero boulders (22 per archetype) + dense medium/small belt
      const isHero = i < 22;
      const radius = isHero ? 10.0 + Math.random() * 42.0 : 5.5 + Math.pow(Math.random(), 0.72) * 88.0;
      const rx = Math.cos(angle) * radius;
      const ry = Math.sin(angle) * radius;
      const rz = -660 + Math.random() * 684;
      const rsc = isHero ? 3.2 + Math.random() * 3.4 : 0.26 + Math.pow(Math.random(), 2.2) * 2.1;
      rockOffsets[i * 4] = rx;
      rockOffsets[i * 4 + 1] = ry;
      rockOffsets[i * 4 + 2] = rz;
      rockOffsets[i * 4 + 3] = rsc;
      if (isHero) heroRecords.push({ x: rx, y: ry, z: rz, scale: rsc });

      // Slow, weighty rotation mostly rolling forward like wheels coming toward the camera (+X dominant axis)
      const ax = 0.85 + Math.random() * 0.35;
      const ay = (Math.random() - 0.5) * 0.48;
      const az = (Math.random() - 0.5) * 0.28;
      const inv = 1.0 / (Math.hypot(ax, ay, az) || 1);
      rockSpin[i * 4] = ax * inv;
      rockSpin[i * 4 + 1] = ay * inv;
      rockSpin[i * 4 + 2] = az * inv;
      // GLSL mat3 is column-major, so negative angle around +X rolls the TOP toward the camera (+Z) and BOTTOM away (-Z)
      rockSpin[i * 4 + 3] = -(0.14 + Math.random() * 0.24) * (Math.random() < 0.90 ? 1 : -0.55);

    }
    // Hero boulders (the first 22) pass close to the camera, so they get a dense mesh; the belt stays light
    const heroCount = 22;
    dummy.position.set(0, 0, 0);
    dummy.updateMatrix();
    for (const [from, to, w, h] of [[0, heroCount, 72, 52], [heroCount, count, 30, 20]]) {
      const rockGeo = buildAsteroidGeometry(archetype, w, h);
      rockGeo.setAttribute("aRockOffset", new InstancedBufferAttribute(rockOffsets.slice(from * 4, to * 4), 4));
      rockGeo.setAttribute("aRockSpin", new InstancedBufferAttribute(rockSpin.slice(from * 4, to * 4), 4));
      const rockMesh = new InstancedMesh(rockGeo, rockMat, to - from);
      rockMesh.frustumCulled = false;
      // Blended only to fade in at the far end; drawn first among blended objects so streaks still depth-test against them
      rockMesh.renderOrder = -1;
      for (let i = 0; i < to - from; i++) rockMesh.setMatrixAt(i, dummy.matrix);
      const rockDepth = withNativeRandom(() => new InstancedMesh(rockGeo, rockDepthMat, to - from));
      rockDepth.frustumCulled = false;
      rockDepth.renderOrder = -2;
      rockMesh.add(rockDepth);
      rockMeshes.push(rockMesh);
      scene.add(rockMesh);
    }
  }

  // Outer-belt asteroid impostor field (2,800 shaded rock impostors spanning z ∈ [-880, +24], r ∈ [34, 264])
  // Flies continuously past the camera outside the central corridor — never shrinks or vanishes ahead of the lens!
  const impCount = 1500;
  const impGeo = new PlaneGeometry(1, 1);
  const impMesh = new InstancedMesh(impGeo, null, impCount);
  impMesh.frustumCulled = false;
  impMesh.renderOrder = -1;

  const impPos = new Float32Array(impCount * 4); // x, y, z, scale
  const impSeed = new Float32Array(impCount * 3); // shapeSeed, mineralType, rotAngle
  for (let i = 0; i < impCount; i++) {
    const a = Math.random() * Math.PI * 2;
    const r = 34.0 + Math.pow(Math.random(), 0.72) * 230.0;
    impPos[i * 4] = Math.cos(a) * r;
    impPos[i * 4 + 1] = Math.sin(a) * r;
    impPos[i * 4 + 2] = -880 + Math.random() * 904;
    impPos[i * 4 + 3] = 0.7 + Math.pow(Math.random(), 2.2) * 5.2;

    impSeed[i * 3] = Math.random() * 100.0;
    impSeed[i * 3 + 1] = Math.random();
    impSeed[i * 3 + 2] = Math.random() * 6.2831;

    dummy.position.set(0, 0, 0);
    dummy.updateMatrix();
    impMesh.setMatrixAt(i, dummy.matrix);
  }
  impGeo.setAttribute("aImpPos", new InstancedBufferAttribute(impPos, 4));
  impGeo.setAttribute("aImpSeed", new InstancedBufferAttribute(impSeed, 3));

  const impMat = new ShaderMaterial({
    transparent: true,
    depthTest: true,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uBg: { value: new Color(0.008, 0.018, 0.042) },
      uPrimary: { value: new Color(0.05, 0.34, 0.58) },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uRockRadius: { value: 1.0 },
      uRockSpreadY: { value: 0.85 },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aImpPos;
      attribute vec3 aImpSeed;
      uniform float uTravelZ;
      uniform float uRockRadius;
      uniform float uRockSpreadY;
      varying vec2 vUv;
      varying vec3 vSeed;
      varying vec3 vCenter;
      varying float vDistZ;
      varying float vFarAlpha;

      void main() {
        vUv = uv;
        vSeed = aImpSeed;
        float z = mod(aImpPos.z + uTravelZ + 880.0, 904.0) - 880.0;
        // Fade in smoothly at far distance (-880..-720) at full constant size
        vFarAlpha = smoothstep(-880.0, -720.0, z);
        float sz = aImpPos.w;

        vec2 xy = vec2(aImpPos.x * uRockRadius, aImpPos.y * uRockRadius * uRockSpreadY);
        vec3 center = vec3(xy, z);
        vCenter = center;
        vDistZ = -z;

        float c = cos(aImpSeed.z), s = sin(aImpSeed.z);
        vec2 rp = mat2(c, -s, s, c) * position.xy * sz;
        vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
        vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
        vec3 worldPos = center + camRight * rp.x + camUp * rp.y;

        gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uBg;
      uniform vec3 uPrimary;
      uniform vec3 uAccent;
      varying vec2 vUv;
      varying vec3 vSeed;
      varying vec3 vCenter;
      varying float vDistZ;
      varying float vFarAlpha;
      ${NOISE_GLSL}

      void main() {
        vec2 p = vUv * 2.0 - 1.0;
        // Irregular rocky asteroid silhouette via low-frequency angular perturbation
        float ang = atan(p.y, p.x);
        float edgeR = 0.78 + 0.14 * sin(ang * 2.0 + vSeed.x) + 0.08 * cos(ang * 3.0 - vSeed.x * 1.7) + 0.05 * sin(ang * 5.0 + vSeed.x * 0.6);
        float r = length(p) / edgeR;
        if (r > 1.0) discard;

        // Analytic sphere-like normal + porous rocky surface detail
        float nz = sqrt(max(1.0 - r * r, 0.001));
        vec3 N = normalize(vec3(p / edgeR, nz));
        float n1 = fbm2(p * 3.6 + vec2(vSeed.x, vSeed.y * 17.0));
        float crater = smoothstep(0.18, 0.62, vnoise2(p * 6.5 + vSeed.x));

        vec3 darkRock = mix(vec3(0.045, 0.046, 0.050), vec3(0.075, 0.056, 0.044), vSeed.y);
        vec3 lightDust = mix(vec3(0.16, 0.155, 0.15), vec3(0.23, 0.18, 0.14), vSeed.y);
        vec3 albedo = mix(darkRock, lightDust, smoothstep(0.25, 0.78, n1)) * (0.65 + 0.35 * crater) * mix(0.5, 1.35, fract(vSeed.x * 0.713));

        vec3 sunL = normalize(vec3(0.9, 0.32, -0.12));
        float ndlSun = pow(max(dot(N, sunL), 0.0), 0.85);
        vec3 toPortal = normalize(uPortalPos - vCenter);
        float ndlPort = pow(max(dot(N, toPortal), 0.0), 0.85);

        vec3 col = albedo * (uPrimary * 0.08 + vec3(1.0, 0.9, 0.78) * 2.0 * ndlSun + uAccent * 0.65 * ndlPort * (0.2 + uPortalOpen));

        float fog = smoothstep(200.0, 620.0, vDistZ);
        gl_FragColor = vec4(col, vFarAlpha * (1.0 - fog * 0.92));
      }
    `,
  });
  impMesh.material = impMat;
  scene.add(impMesh);

  // Reusable broken ancient monolith ring arches + hero asteroid orbiting pebbles & gravel/ice tails
  const ancientRings = createAncientRingArches({ ringCount: 3, radiusMin: 58, radiusMax: 72 });
  scene.add(ancientRings.mesh);

  const heroDebris = createHeroDebrisSystem(heroRecords, { pebblesPerHero: 5, tailsPerHero: 6 });
  scene.add(heroDebris.pebbleMesh);

  const cometTrails = createCometTrails({ sparkCount: 600 });
  // Drawn after the opaque pass against its depth (post.js), so rocks blend into the gas instead of clipping it
  const lateScene = new Scene();
  lateScene.add(cometTrails.mesh);
  // Additive pieces drawn after the comet layer (post.js) so its gas doesn't cover them
  const overlayScene = new Scene();
  overlayScene.add(cometTrails.sparkMesh);
  // Second comet half a crossing behind the first, for fields with no asteroid belt so the sky is never empty
  const cometTrails2 = createCometTrails({ sparkCount: 300 });
  lateScene.add(cometTrails2.mesh);
  overlayScene.add(cometTrails2.sparkMesh);

  const streaks = createStreakField({
    count: 170,
    rMin: 4.0,
    rMax: 30,
    baseLength: 3.2,
    baseWidth: 0.09,
    goldRatio: 0.72,
    speedScale: 1.35,
  });
  overlayScene.add(streaks.mesh);

  let snapPickCursor = 0;
  let activeSnap = nebula.snapshots?.[0] ?? null;
  let activeCompName = "";

  return {
    name: "space",
    lateScene,
    overlayScene,
    label: "Space",
    scene,
    getActiveNebulaTexture() {
      return skyMat.uniforms.uNebulaTex.value;
    },
    getActiveNebulaInfo() {
      return activeSnap ? { ...activeSnap, compName: activeCompName } : null;
    },
    applyVariation({ palette, paletteIdx = 0, dist, distIdx = 0, seed }) {
      const rnd = seed != null;
      activeCompName = dist.name || "";
      const snaps = nebula.snapshots;
      if (snaps && snaps.length) {
        // Cycle through the growing pool of background-generated nebulas (always picking a fresh one when available)
        const idx = snaps.length > 1 ? (snapPickCursor++ % snaps.length) : 0;
        const chosen = snaps[idx];
        activeSnap = chosen;
        skyMat.uniforms.uNebulaTex.value = chosen.texture;
        if (chosen.skyOffset) {
          skyMat.uniforms.uNebulaOffset.value.set(chosen.skyOffset.x, chosen.skyOffset.y, 0);
        }
      }
      skyMat.uniforms.uStarSeed.value = Math.random() * 500.0;
      skyMat.uniforms.uBg.value.copy(palette.bg);
      skyMat.uniforms.uPrimary.value.copy(palette.primary);
      skyMat.uniforms.uAccent.value.copy(palette.accent);
      skyMat.uniforms.uAccentHot.value.copy(palette.accentHot);
      skyMat.uniforms.uSecondary.value.copy(palette.secondary);
      skyMat.uniforms.uNebulaScale.value = (dist.nebulaScale ?? 54) * (rnd ? 0.78 + Math.random() * 0.48 : 1.0);
      skyMat.uniforms.uNebulaDensityMult.value = (dist.nebulaDensity ?? 1.0) * (rnd ? 0.80 + Math.random() * 0.42 : 1.0);
      skyMat.uniforms.uNebulaRot.value = (dist.nebulaRot ?? 0.0) + (rnd ? (Math.random() - 0.5) * 6.283 : 0.0);

      // Toggle components per composition preset so each visit feels genuinely distinct
      const showAsteroids = dist.asteroids !== false;
      const showImpostors = dist.impostors !== false;
      const showRings = dist.rings !== false;
      const showMoonlets = dist.moonlets !== false && showAsteroids;
      const showTails = dist.tails !== false && showAsteroids;
      const showComets = dist.comets === true;
      const showStreaks = dist.streaks !== false;

      for (const rm of rockMeshes) rm.visible = showAsteroids;
      impMesh.visible = showImpostors;
      ancientRings.mesh.visible = showRings;
      heroDebris.pebbleMesh.visible = showMoonlets;
      heroDebris.tailMesh.visible = showTails;
      // A field with no asteroid belt always has a comet: two half a cycle apart, each shown only for the middle of
      // its crossing, so exactly one is on screen at a time
      const sparse = !showAsteroids;
      cometTrails.material.uniforms.uWindow.value = sparse ? 1 : 0;
      cometTrails2.material.uniforms.uWindow.value = sparse ? 1 : 0;
      cometTrails.mesh.visible = showComets || sparse;
      cometTrails.sparkMesh.visible = showComets || sparse;
      cometTrails2.mesh.visible = sparse;
      cometTrails2.sparkMesh.visible = sparse;
      streaks.mesh.visible = showStreaks;
      rockMat.uniforms.uCrackedEnable.value = dist.cracked ?? 1.0;

      const rockRadius = (dist.rockRadius ?? 1.0) * (rnd ? 0.84 + Math.random() * 0.34 : 1.0);
      const rockScale = (dist.rockScale ?? 1.0) * (rnd ? 0.78 + Math.random() * 0.46 : 1.0);
      const rockSpreadY = (dist.rockSpreadY ?? 0.85) * (rnd ? 0.78 + Math.random() * 0.44 : 1.0);
      const vortexTwist = (dist.vortexTwist ?? 0.0) + (rnd ? (Math.random() - 0.5) * 0.45 : 0.0);

      rockMat.uniforms.uBg.value.copy(palette.bg);
      rockMat.uniforms.uPrimary.value.copy(palette.primary);
      rockMat.uniforms.uAccent.value.copy(palette.accent);
      rockMat.uniforms.uSecondary.value.copy(palette.secondary);
      rockMat.uniforms.uRockRadius.value = rockRadius;
      rockMat.uniforms.uRockScale.value = rockScale;
      rockMat.uniforms.uRockSpreadY.value = rockSpreadY;
      rockMat.uniforms.uVortexTwist.value = vortexTwist;

      impMat.uniforms.uBg.value.copy(palette.bg);
      impMat.uniforms.uPrimary.value.copy(palette.primary);
      impMat.uniforms.uAccent.value.copy(palette.accent);
      impMat.uniforms.uRockRadius.value = rockRadius;
      impMat.uniforms.uRockSpreadY.value = rockSpreadY;

      ancientRings.applyPalette(palette);
      heroDebris.applyVariation(palette, dist);
      cometTrails.applyPalette(palette);
      cometTrails2.applyPalette(palette);
      // Half of the comet's 600-unit cycle (uSeed is scaled by 191 in its shader)
      cometTrails2.material.uniforms.uSeed.value = cometTrails.material.uniforms.uSeed.value + 300.0 / 191.0;

      streaks.material.uniforms.uWarmColor.value.copy(palette.accent).multiplyScalar(0.6);
      streaks.material.uniforms.uCoolColor.value.copy(palette.secondary).multiplyScalar(0.6);
    },
    update(ctx) {
      sky.position.copy(ctx.camPos);
      skyMat.uniforms.uTime.value = ctx.time;
      skyMat.uniforms.uTravelZ.value = ctx.travelZ;
      skyMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      skyMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      rockMat.uniforms.uTime.value = ctx.time;
      rockMat.uniforms.uTravelZ.value = ctx.travelZ;
      rockMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      rockMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      impMat.uniforms.uTime.value = ctx.time;
      impMat.uniforms.uTravelZ.value = ctx.travelZ;
      impMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      impMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      ancientRings.update(ctx);
      heroDebris.update(ctx);
      cometTrails.update(ctx);
      cometTrails2.update(ctx);

      streaks.material.uniforms.uTime.value = ctx.time;
      streaks.material.uniforms.uTravelZ.value = ctx.travelZ;
      streaks.material.uniforms.uBoost.value = ctx.boost;
      streaks.material.uniforms.uPortalPos.value.copy(ctx.portalPos);
      streaks.material.uniforms.uPortalOpen.value = ctx.portalOpen;
    },
  };
}

// ---------------------------------------------------------------------------
// WORLD 2: WATER (Volumetric Cumulus Sky + Multi-Mood 14-Octave Ocean)
// ---------------------------------------------------------------------------
// Sky colour near the horizon along a view ray (the clear sky's gradient, horizon band and sun aureole):
// what far props fade into, so they dissolve into the sky behind them instead of a flat horizon colour
const WATER_HAZE_GLSL = /* glsl */ `
vec3 waterHaze(vec3 rd, vec3 sunDir, vec3 sunCol, vec3 skyHorizon, vec3 skyZenith) {
  vec3 d = normalize(vec3(rd.x, clamp(rd.y, 0.018, 0.06), rd.z));
  vec3 col = mix(skyHorizon, skyZenith, pow(clamp(d.y * 1.95, 0.0, 1.0), 0.55));
  float sunAlign = max(dot(d, sunDir), 0.0);
  col += mix(skyHorizon, sunCol * 0.48, 0.45 * pow(sunAlign, 2.5)) * exp(-d.y * 12.0) * 0.34;
  return col + sunCol * (0.11 * pow(sunAlign, 8.0) + 0.52 * pow(sunAlign, 64.0));
}
`;

// The sky as drawn behind a direction (a small render of the water sky), read just above the horizon at the lowest
const SKY_BEHIND_GLSL = /* glsl */ `
uniform sampler2D uSkyTex;
uniform mat4 uSkyVP;
uniform float uSkyOn;
vec3 skyBehind(vec3 rd, vec3 fallback) {
  if (uSkyOn < 0.5) return fallback;
  vec4 c = uSkyVP * vec4(normalize(vec3(rd.x, max(rd.y, 0.02), rd.z)), 0.0);
  vec2 uv = c.w > 1e-4 ? clamp(c.xy / c.w * 0.5 + 0.5, 0.0, 1.0) : vec2(0.5);
  return texture2D(uSkyTex, uv).rgb;
}
`;

const WATER_SKY_EVAL_GLSL = /* glsl */ `
float hgPhase(float cosTheta, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * 3.14159 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
}

// Fast 3D cumulus cloud density field in world-scaled atmospheric slab
float sampleWaterCloud(vec3 p, float hFrac, float cover, float cScale, float time, float travelZ, bool hiDetail) {
  if (hFrac <= 0.0 || hFrac >= 1.0) return 0.0;
  vec2 drift = vec2(time * 9.0, -travelZ * 0.65);
  vec2 q = (p.xz + drift) * 0.00085 * cScale;

  // Macro cumulus banks + 3D billowing structure (remapped to full 0..1 before coverage)
  float macro = fbm2(q * 0.58 + vec2(2.3, -1.7));
  float body3 = fbm3(vec3(q * 1.45, hFrac * 1.65 + 0.25));
  float raw = smoothstep(0.28, 0.74, mix(macro, body3, 0.48));

  float cov = smoothstep(1.0 - cover * 1.05, 1.0 - cover * 1.05 + 0.34, raw);
  if (cov <= 0.001) return 0.0;

  // Flat condensation base, towering cumulus domes proportional to local coverage
  float topH = 0.28 + 0.72 * cov;
  float hProf = smoothstep(0.0, 0.12, hFrac) * smoothstep(topH, topH * 0.38, hFrac);
  float d = cov * hProf;
  if (d <= 0.001) return 0.0;

  if (hiDetail) {
    // Sculpted cauliflower cumulus puffs eroding edges & crowns
    float p1 = fbm3(vec3(q * 3.6 + vec2(0.0, time * 0.025), hFrac * 4.0));
    float p2 = 1.0 - abs(vnoise3(vec3(q * 7.5 - vec2(time * 0.03, 0.0), hFrac * 7.5)) * 2.0 - 1.0);
    float p3 = 1.0 - abs(vnoise3(vec3(q * 15.0, hFrac * 14.0)) * 2.0 - 1.0);
    float erode = ((1.0 - p1) * 0.56 + p2 * 0.28 + p3 * 0.16) * (0.48 + 0.24 * hFrac);
    d = clamp((d - erode * (1.0 - d * 0.48)) * 2.25, 0.0, 1.0);
  } else {
    d = clamp(d * 1.45, 0.0, 1.0);
  }
  return d;
}

vec3 evalWaterAtmosphere(
  vec3 d, float time, float travelZ,
  vec3 sunDir, vec3 sunCol, vec3 skyZenith, vec3 skyHorizon,
  float cirrusAmt, float starVis,
  vec3 portalPos, float portalOpen, vec3 accent
) {
  float elev = max(d.y, 0.0);
  // Rich zenith-to-horizon Rayleigh gradient
  vec3 col = mix(skyHorizon, skyZenith, pow(clamp(elev * 1.95, 0.0, 1.0), 0.55));

  // Focused horizon atmospheric scatter belt
  float horizBand = exp(-abs(d.y) * 12.0);
  float sunAlign = max(dot(d, sunDir), 0.0);
  col += mix(skyHorizon, sunCol * 0.48, 0.45 * pow(sunAlign, 2.5)) * horizBand * 0.34;

  // Crisp solar/lunar aureole + disc (controlled so clouds keep high contrast)
  col += sunCol * (0.11 * pow(sunAlign, 8.0) + 0.52 * pow(sunAlign, 64.0));
  float sunDisc = smoothstep(0.9988, 0.9996, sunAlign);
  col += sunCol * sunDisc * 4.0;

  // High-altitude sunlit ice-crystal cirrus wisps
  if (d.y > 0.01 && cirrusAmt > 0.01) {
    vec2 cUv = (d.xz / (d.y + 0.16)) * 0.72 + vec2(time * 0.008, -travelZ * 0.0005);
    float w1 = fbm2(cUv * vec2(1.4, 0.42));
    float w2 = fbm2(cUv * vec2(3.1, 1.05) + vec2(w1 * 1.4, -w1 * 0.8));
    float cMask = smoothstep(0.54, 0.88, w1 * 0.55 + w2 * 0.45) * smoothstep(0.01, 0.22, d.y) * cirrusAmt;
    vec3 cLit = mix(skyHorizon * 0.9 + vec3(0.16), sunCol * 0.85, 0.42 + 0.48 * pow(sunAlign, 3.0));
    col = mix(col, cLit, clamp(cMask * 0.52, 0.0, 0.62));
  }

  // Crisp pinpoint night stars (only visible in twilight/night moods)
  if (starVis > 0.01 && d.y > 0.02) {
    float st = starLayer(d, 150.0, 0.935, time);
    float upMask = smoothstep(0.02, 0.28, d.y);
    col += mix(vec3(0.82, 0.92, 1.0), vec3(1.0, 0.92, 0.80), hash13(floor(d * 150.0))) * st * 2.8 * upMask * starVis;
  }

  // Portal atmospheric bloom when a portal is open ahead
  if (portalOpen > 0.005) {
    vec3 pDir = normalize(portalPos);
    float pAlign = max(dot(d, pDir), 0.0);
    col += accent * 0.65 * pow(pAlign, 10.0) * portalOpen;
    col += (accent + vec3(0.55)) * pow(pAlign, 85.0) * 1.4 * portalOpen;
  }
  return col;
}

vec3 evalWaterSky(
  vec3 d, float time, float travelZ,
  vec3 sunDir, vec3 sunCol, vec3 skyZenith, vec3 skyHorizon,
  float cloudCover, float cloudDensity, float cloudScale, float cloudTopScale,
  vec3 cloudDark, float cirrusAmt, float lightningAmt, float starVis,
  vec3 portalPos, float portalOpen, vec3 accent,
  bool hiQuality, float jitter
) {
  vec3 skyCol = evalWaterAtmosphere(
    d, time, travelZ, sunDir, sunCol, skyZenith, skyHorizon,
    cirrusAmt, starVis, portalPos, portalOpen, accent
  );

  // Curved planetary cloud slab raymarch
  if (d.y > -0.01 && cloudCover > 0.02) {
    const float PLANET_R = 14000.0;
    float h0 = 180.0;
    float h1 = h0 + 480.0 * cloudTopScale;

    float b = PLANET_R * d.y;
    float t0 = -b + sqrt(max(b * b + 2.0 * PLANET_R * h0 + h0 * h0, 0.0));
    float t1 = -b + sqrt(max(b * b + 2.0 * PLANET_R * h1 + h1 * h1, 0.0));
    t1 = min(t1, 5200.0);

    if (t1 > t0 + 1.0) {
      int STEPS = hiQuality ? 22 : 6;
      float dt = (t1 - t0) / float(STEPS);
      float cosTheta = dot(d, sunDir);
      // Dual-lobe Henyey-Greenstein phase: crisp silver lining + soft back-scatter
      float phase = mix(hgPhase(cosTheta, -0.25), hgPhase(cosTheta, 0.74), 0.70) * 4.2 + 0.36;

      // Occasional distant storm sheet-lightning pulse
      float flashPulse = 0.0;
      if (lightningAmt > 0.1) {
        float fl = sin(time * 2.1) * sin(time * 5.7 + 1.3) * sin(time * 13.3);
        flashPulse = smoothstep(0.55, 0.94, fl) * lightningAmt;
      }

      vec3 accum = vec3(0.0);
      float trans = 1.0;

      for (int i = 0; i < 22; i++) {
        if (i >= STEPS || trans < 0.025) break;
        float t = t0 + (float(i) + jitter) * dt;
        vec3 p = d * t;
        float alt = length(p + vec3(0.0, PLANET_R, 0.0)) - PLANET_R;
        float hFrac = clamp((alt - h0) / max(h1 - h0, 1.0), 0.0, 1.0);

        float dens = sampleWaterCloud(p, hFrac, cloudCover, cloudScale, time, travelZ, hiQuality);
        if (dens > 0.004) {
          float sigma = dens * cloudDensity * 0.024;
          float stepAlpha = 1.0 - exp(-sigma * dt);

          // Directional sun shadow taps inside the cloud volume (2 balanced taps when dense)
          float sunOpt = 0.0;
          if (dens > 0.014) {
            if (hiQuality) {
              for (int s = 1; s <= 2; s++) {
                float sd = float(s) * float(s) * 44.0;
                vec3 sp = p + sunDir * sd;
                float sAlt = length(sp + vec3(0.0, PLANET_R, 0.0)) - PLANET_R;
                float sH = clamp((sAlt - h0) / max(h1 - h0, 1.0), 0.0, 1.0);
                if (sH < 1.0) {
                  sunOpt += sampleWaterCloud(sp, sH, cloudCover, cloudScale, time, travelZ, false) * (float(s) * 52.0);
                }
              }
            } else {
              vec3 sp = p + sunDir * 105.0;
              float sAlt = length(sp + vec3(0.0, PLANET_R, 0.0)) - PLANET_R;
              float sH = clamp((sAlt - h0) / max(h1 - h0, 1.0), 0.0, 1.0);
              if (sH < 1.0) {
                sunOpt = sampleWaterCloud(sp, sH, cloudCover, cloudScale, time, travelZ, false) * 140.0;
              }
            }
          }
          sunOpt *= cloudDensity * 0.026;

          // Multi-scatter Beer + powder term for sculptural sunlit crowns & dark bellies
          float beer = exp(-sunOpt);
          float powder = 1.0 - 0.72 * exp(-sunOpt * 2.4);
          float multiScatter = beer * powder + 0.24 * exp(-sunOpt * 0.26);

          // Vertical ambient sky/ocean bounce (dark moody bellies, bright sunlit crowns)
          vec3 ambient = mix(cloudDark * 0.85, skyHorizon * 0.62 + skyZenith * 0.55, 0.14 + 0.86 * pow(hFrac, 0.8));
          vec3 direct = sunCol * multiScatter * phase * 0.72;

          // Internal storm sheet-lightning glow
          if (flashPulse > 0.01) {
            float boltCell = smoothstep(0.50, 0.90, vnoise2(p.xz * 0.0009 + vec2(floor(time * 0.7) * 3.1)));
            direct += vec3(0.65, 0.84, 1.45) * flashPulse * boltCell * (1.2 - hFrac * 0.7) * 2.8;
          }

          // Subtle aerial perspective blend toward horizon haze (kept gentle so clouds stay crisp)
          float aerial = (1.0 - exp(-t * 0.00018)) * 0.58;
          vec3 sampleCol = mix(ambient + direct, skyHorizon, aerial);

          accum += trans * stepAlpha * sampleCol;
          trans *= (1.0 - stepAlpha);
        }
      }

      // Smoothly fade clouds right at the extreme horizon grazing line
      float horizonFade = smoothstep(-0.005, 0.035, d.y);
      skyCol = mix(skyCol, accum + skyCol * trans, horizonFade);
    }
  }

  return skyCol;
}
`;

function createWaterWorld() {
  const scene = new Scene();

  const skyGeo = new SphereGeometry(650, 48, 32);
  const skyMat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -90) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSunDir: { value: new Vector3(0.36, 0.14, -0.92).normalize() },
      uSunCol: { value: new Color(2.4, 1.42, 0.70) },
      uSkyZenith: { value: new Color(0.05, 0.15, 0.34) },
      uSkyHorizon: { value: new Color(0.68, 0.44, 0.28) },
      uCloudCover: { value: 0.56 },
      uCloudDensity: { value: 1.08 },
      uCloudScale: { value: 1.0 },
      uCloudTop: { value: 1.05 },
      uCloudDark: { value: new Color(0.14, 0.19, 0.32) },
      uCirrus: { value: 0.45 },
      uLightning: { value: 0.0 },
      uStarVis: { value: 0.0 },
      uWaterDeep: { value: new Color(0.005, 0.024, 0.055) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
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
      uniform float uCloudCover;
      uniform float uCloudDensity;
      uniform float uCloudScale;
      uniform float uCloudTop;
      uniform vec3 uCloudDark;
      uniform float uCirrus;
      uniform float uLightning;
      uniform float uStarVis;
      uniform vec3 uWaterDeep;
      varying vec3 vDir;
      ${NOISE_GLSL}
      ${WATER_SKY_EVAL_GLSL}
      void main() {
        // 4x4 ordered Bayer jitter to eliminate cloud raymarch banding
        ivec2 p = ivec2(gl_FragCoord.xy) & 3;
        int idx = p.x + p.y * 4;
        float bayer = (
          idx == 0 ? 0.0 : idx == 1 ? 8.0 : idx == 2 ? 2.0 : idx == 3 ? 10.0 :
          idx == 4 ? 12.0 : idx == 5 ? 4.0 : idx == 6 ? 14.0 : idx == 7 ? 6.0 :
          idx == 8 ? 3.0 : idx == 9 ? 11.0 : idx == 10 ? 1.0 : idx == 11 ? 9.0 :
          idx == 12 ? 15.0 : idx == 13 ? 7.0 : idx == 14 ? 13.0 : 5.0
        ) / 16.0;

        vec3 d = normalize(vDir);
        if (d.y <= -0.055) {
          gl_FragColor = vec4(uWaterDeep, 1.0);
          return;
        }
        vec3 col = evalWaterSky(
          d, uTime, uTravelZ,
          uSunDir, uSunCol, uSkyZenith, uSkyHorizon,
          uCloudCover, uCloudDensity, uCloudScale, uCloudTop,
          uCloudDark, uCirrus, uLightning, uStarVis,
          uPortalPos, uPortalOpen, uAccent,
          true, bayer
        );
        // Below horizon, transition to abyssal water color so translucent ocean surface blends cleanly
        col = mix(col, uWaterDeep, smoothstep(0.0, -0.055, d.y));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const sky = new Mesh(skyGeo, skyMat);
  sky.renderOrder = 0;
  scene.add(sky);

  // The sky rendered small each frame, so far props fade into exactly the sky behind them, clouds included
  // (built with the unseeded random: three's ids would otherwise shift the seeded layout)
  const seededRandom = Math.random;
  Math.random = nativeRandom;
  const skyProbe = {
    target: new WebGLRenderTarget(160, 90, { type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter, depthBuffer: false }),
    scene: new Scene(),
    mesh: new Mesh(skyGeo, skyMat),
  };
  Math.random = seededRandom;
  skyProbe.mesh.frustumCulled = false;
  skyProbe.scene.add(skyProbe.mesh);
  const skyBehindU = { uSkyTex: { value: skyProbe.target.texture }, uSkyVP: { value: new Matrix4() }, uSkyOn: { value: 0 } };

  // Photorealistic open-ocean surface extending far to the horizon (semi-translucent at steep angles so submerged keels & pylons show through)
  const oceanGeo = new PlaneGeometry(920, 620, 220, 180);
  oceanGeo.rotateX(-Math.PI / 2);
  const oceanMat = new ShaderMaterial({
    transparent: true,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uBoost: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -90) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uAccentHot: { value: new Color(1.95, 1.55, 1.0) },
      uSecondary: { value: new Color(0.22, 0.72, 0.98) },
      uSunDir: { value: new Vector3(0.36, 0.14, -0.92).normalize() },
      uSunCol: { value: new Color(2.4, 1.42, 0.70) },
      uSkyZenith: { value: new Color(0.05, 0.15, 0.34) },
      uSkyHorizon: { value: new Color(0.68, 0.44, 0.28) },
      uCloudCover: { value: 0.56 },
      uCloudDensity: { value: 1.08 },
      uCloudScale: { value: 1.0 },
      uCloudTop: { value: 1.05 },
      uCloudDark: { value: new Color(0.14, 0.19, 0.32) },
      uCirrus: { value: 0.45 },
      uLightning: { value: 0.0 },
      uStarVis: { value: 0.0 },
      uWaterDeep: { value: new Color(0.005, 0.024, 0.055) },
      uWaterSSS: { value: new Color(0.04, 0.34, 0.36) },
      uWaveHeight: { value: 1.18 },
      uWaveChop: { value: 1.02 },
      uWaveFreq: { value: 0.92 },
      uCrossSea: { value: 0.25 },
      uMicroChop: { value: 0.95 },
      uFoamLevel: { value: 0.55 },
      uSeaLevel: { value: -5.6 },
      uWindAngle: { value: 0.35 },
      uBiolum: { value: 0.0 },
      uSlickStrength: { value: 0.38 },
      uFishAmt: { value: 1.0 },
      uJellyAmt: { value: 0.0 },
      uPylonVis: { value: 1.0 },
      uPylons: { value: Array.from({ length: 18 }, () => new Vector4(0, -999, 2, 20)) },
      uReflMap: { value: null },
      uReflVP: { value: new Matrix4() },
      uHasRefl: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform float uWaveHeight;
      uniform float uWaveFreq;
      uniform float uCrossSea;
      uniform float uSeaLevel;
      uniform float uWindAngle;
      varying vec3 vWorldPos;
      varying float vSwellH;

      // Fast 4-wave exponential swell + optional cross-sea train for authentic 3D silhouette
      float swellWaves(vec2 pos, float t) {
        float c = cos(uWindAngle), s = sin(uWindAngle);
        vec2 p1 = mat2(c, -s, s, c) * pos;
        float iter = 0.0;
        float freq = 0.105 * uWaveFreq;
        float weight = 1.0;
        float sumV = 0.0;
        float sumW = 0.0;
        float speed = 1.42;
        for (int i = 0; i < 4; i++) {
          vec2 dir = vec2(sin(iter), cos(iter));
          float x = dot(dir, p1) * freq + t * speed;
          float w = exp(sin(x) - 1.0);
          float dw = -w * cos(x);
          p1 += dir * dw * weight * 0.38;
          sumV += w * weight;
          sumW += weight;
          weight *= 0.68;
          freq *= 1.38;
          speed *= 1.12;
          iter += 12.32399963;
        }
        float h = (sumV / sumW - 0.5) * 2.8 * uWaveHeight;
        if (uCrossSea > 0.02) {
          float c2 = cos(uWindAngle + 1.15), s2 = sin(uWindAngle + 1.15);
          vec2 p2 = mat2(c2, -s2, s2, c2) * pos;
          float cx = p2.y * 0.14 * uWaveFreq - t * 1.65;
          float cw = (exp(sin(cx) - 1.0) - 0.5) * 1.45 * uWaveHeight * uCrossSea;
          h += cw * 0.55;
        }
        return h;
      }

      void main() {
        const float cellZ = 620.0 / 180.0;
        float zFrac = mod(uTravelZ, cellZ);
        vec3 p = position;
        p.z += zFrac - 280.0;
        vec2 wuv = vec2(p.x, p.z - uTravelZ);

        float farDamp = 1.0 - smoothstep(240.0, 560.0, -p.z);
        float h = swellWaves(wuv, uTime) * farDamp;
        p.y = min(uSeaLevel + h, cameraPosition.y - 3.6);

        vSwellH = h;
        vec4 wp = modelMatrix * vec4(p, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform float uBoost;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uAccentHot;
      uniform vec3 uSecondary;
      uniform vec3 uSunDir;
      uniform vec3 uSunCol;
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform float uCloudCover;
      uniform float uCloudDensity;
      uniform float uCloudScale;
      uniform float uCloudTop;
      uniform vec3 uCloudDark;
      uniform float uCirrus;
      uniform float uLightning;
      uniform float uStarVis;
      uniform vec3 uWaterDeep;
      uniform vec3 uWaterSSS;
      uniform float uWaveHeight;
      uniform float uWaveChop;
      uniform float uWaveFreq;
      uniform float uCrossSea;
      uniform float uMicroChop;
      uniform float uFoamLevel;
      uniform float uSeaLevel;
      uniform float uWindAngle;
      uniform float uBiolum;
      uniform float uSlickStrength;
      uniform float uFishAmt;
      uniform float uJellyAmt;
      uniform float uPylonVis;
      uniform vec4 uPylons[18];
      uniform sampler2D uReflMap;
      uniform mat4 uReflVP;
      uniform float uHasRefl;
      varying vec3 vWorldPos;
      varying float vSwellH;
      ${NOISE_GLSL}
      ${WATER_SKY_EVAL_GLSL}

      // Single swimming fish silhouette SDF in local coords (swimming toward -Z)
      float fishSilhouette(vec2 p, float len, float wid, float phase, float t) {
        // Tail wag bends lateral coordinate along the spine
        float along = p.y / max(len, 0.01); // -1 (head) .. +1 (tail)
        float wag = sin(t * 10.5 - along * 4.2 + phase) * 0.24 * smoothstep(-0.35, 1.0, along);
        float lx = p.x - wag * wid * 2.2;
        if (abs(along) > 1.08 || abs(lx) > wid * 2.6) return 0.0;
        // Streamlined fusiform body + forked caudal fin
        float bodyW = wid * smoothstep(-1.0, -0.35, along) * mix(1.0, 0.16, smoothstep(-0.35, 0.65, along));
        float tailW = wid * 0.85 * smoothstep(0.55, 1.0, along) * smoothstep(1.08, 0.85, along);
        float halfW = max(bodyW, tailW);
        float d = smoothstep(halfW + 0.14, halfW * 0.35, abs(lx)) * smoothstep(1.06, 0.85, abs(along));
        return d;
      }

      // Giant graceful manta-ray shadow silhouette (wingspan ~ 12 units)
      float mantaSilhouette(vec2 p, float phase, float t) {
        if (abs(p.x) > 8.5 || abs(p.y) > 9.5) return 0.0;
        float flap = 0.88 + 0.14 * sin(t * 1.9 + phase);
        vec2 q = vec2(abs(p.x) / flap, p.y);
        // Swept diamond pectoral wings
        float frontEdge = -q.y - 3.6 + q.x * 0.62;
        float backEdge = q.y - 2.2 + q.x * 0.36;
        float wingTip = q.x - 6.2;
        float wingD = max(max(frontEdge, backEdge), wingTip);
        float wing = smoothstep(0.65, -0.35, wingD);
        // Long whip tail trailing behind (+y)
        float tailWag = sin(t * 3.4 - q.y * 0.55 + phase) * 0.35 * smoothstep(1.5, 8.5, q.y);
        float tail = smoothstep(0.28, 0.05, abs(p.x - tailWag)) * smoothstep(1.2, 2.4, q.y) * smoothstep(9.2, 5.0, q.y);
        return clamp(max(wing, tail), 0.0, 1.0);
      }

      // 14-octave exponential wave-drag spectrum + cross-sea + macro swell-group envelope
      vec2 getOceanWaves(vec2 pos, float t, float detailAtten, float capAtten) {
        // Macro wave-group modulation (sets of bigger rolling swells vs calmer lanes)
        float groupEnv = 0.72 + 0.56 * vnoise2(pos * 0.014 + vec2(t * 0.035, -t * 0.025));

        float c = cos(uWindAngle), s = sin(uWindAngle);
        vec2 p = mat2(c, -s, s, c) * pos;

        float iter = 0.0;
        float freq = 0.105 * uWaveFreq;
        float weight = 1.0;
        float sumV = 0.0;
        float sumW = 0.0;
        float speed = 1.42;
        float crest = 0.0;

        for (int i = 0; i < 14; i++) {
          vec2 dir = vec2(sin(iter), cos(iter));
          // Blend secondary cross-sea wave train on alternating mid octaves
          if (uCrossSea > 0.02 && (i == 1 || i == 3 || i == 5)) {
            dir = normalize(mix(dir, vec2(cos(iter * 0.7 + 1.15), -sin(iter * 0.7 + 1.15)), uCrossSea * 0.85));
          }
          float x = dot(dir, p) * freq + t * speed;
          float w = exp(sin(x) - 1.0);
          float dw = -w * cos(x);
          p += dir * dw * weight * 0.44 * uWaveChop;

          float octFade = i < 5 ? 1.0 : (i < 9 ? detailAtten : detailAtten * capAtten);
          float wEff = weight * octFade;
          sumV += w * wEff;
          sumW += wEff;
          if (i >= 2 && i <= 7) crest += pow(w, 3.0) * wEff;

          weight *= 0.80;
          freq *= 1.24;
          speed *= 1.08;
          iter += 12.32399963;
        }
        return vec2((sumV / max(sumW, 0.001)) * 2.9 * uWaveHeight * groupEnv, (crest / max(sumW, 0.001)) * groupEnv);
      }

      float ggxSpec(vec3 N, vec3 V, vec3 L, float rough) {
        vec3 H = normalize(V + L);
        float ndh = max(dot(N, H), 0.0);
        float ndl = max(dot(N, L), 0.0);
        float ndv = max(dot(N, V), 0.001);
        float a = rough * rough;
        float a2 = a * a;
        float d = ndh * ndh * (a2 - 1.0) + 1.0;
        float D = a2 / (3.14159 * d * d);
        float k = (rough + 1.0) * (rough + 1.0) / 8.0;
        float G = (ndl / (ndl * (1.0 - k) + k)) * (ndv / (ndv * (1.0 - k) + k));
        return min((D * G) / (4.0 * ndl * ndv + 0.002), 16.0);
      }

      void main() {
        vec2 wuv = vec2(vWorldPos.x, vWorldPos.z - uTravelZ);
        float dist = length(vWorldPos.xz - cameraPosition.xz);
        float detailAtten = 1.0 - smoothstep(40.0, 230.0, dist);

        // Wind-gust capillary slicks ("cat's-paws"): smooth glassy bands alternating with wind-ruffled water
        float cw = cos(uWindAngle), sw = sin(uWindAngle);
        vec2 windUv = mat2(cw, -sw, sw, cw) * wuv;
        float slickNoise = fbm2(windUv * vec2(0.018, 0.055) + vec2(uTime * 0.04, 0.0));
        float slickMask = smoothstep(0.38, 0.68, slickNoise) * uSlickStrength;
        float capAtten = mix(1.0, 0.24, slickMask);

        float eps = 0.045 + dist * 0.0022;
        vec2 w0 = getOceanWaves(wuv, uTime, detailAtten, capAtten);
        float hx = getOceanWaves(wuv + vec2(eps, 0.0), uTime, detailAtten, capAtten).x;
        float hz = getOceanWaves(wuv + vec2(0.0, eps), uTime, detailAtten, capAtten).x;

        vec3 N = normalize(vec3(w0.x - hx, eps, w0.x - hz));
        // Analytic directional wind-chop wavelets (golden-angle irrational spread + wave-group modulation, zero crisscross or noise!)
        if (uMicroChop > 0.02) {
          float microAtten = (1.0 - smoothstep(30.0, 230.0, dist)) * capAtten * uMicroChop;
          if (microAtten > 0.01) {
            vec2 gradW = vec2(0.0);
            float wFreq = 1.45 * uWaveFreq;
            float wAmp = 0.072;
            float wSpd = 2.8;
            float wIter = 17.43;
            vec2 mp = wuv;
            for (int k = 0; k < 8; k++) {
              vec2 d = vec2(sin(wIter), cos(wIter));
              // Slight domain-warp & organic wave-packet phase drift so wavelets break into short natural wind ripples
              float ph = dot(d, mp) * wFreq + uTime * wSpd + float(k) * 2.17;
              float wv = exp(sin(ph) - 1.0);
              float dph = wv * cos(ph);
              mp += d * (-dph) * wAmp * 3.4;
              gradW += d * (dph * wFreq * wAmp);
              wFreq *= 1.27;
              wAmp *= 0.78;
              wSpd *= 1.11;
              wIter += 12.32399963;
            }
            // Modulate wavelet packets by gentle wind-gust patchiness
            float gustEnv = 0.55 + 0.65 * vnoise2(windUv * vec2(0.11, 0.24) + vec2(uTime * 0.14, 0.0));
            N = normalize(N - vec3(gradW.x, 0.0, gradW.y) * (microAtten * gustEnv));
          }
        }
        N = normalize(mix(vec3(0.0, 1.0, 0.0), N, 1.0 - smoothstep(180.0, 480.0, dist)));

        vec3 V = normalize(cameraPosition - vWorldPos);
        float ndv = max(dot(N, V), 0.001);

        // True Schlick Fresnel for water (IOR 1.333 -> F0 = 0.02)
        float fresnel = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);

        // Cast drifting dappled cloud shadows onto the ocean surface along uSunDir
        float cloudShadow = 1.0;
        if (uCloudCover > 0.05) {
          float hitT = 260.0 / max(uSunDir.y, 0.14);
          vec3 cloudHit = vec3(vWorldPos.x, 0.0, vWorldPos.z) + uSunDir * hitT;
          float cDens = sampleWaterCloud(cloudHit, 0.42, uCloudCover, uCloudScale, uTime, uTravelZ, false);
          cloudShadow = mix(1.0, 0.32, clamp(cDens * uCloudDensity * 1.15, 0.0, 1.0));
        }

        // True volumetric sky & cloud reflection along R (fast 8-step volumetric pass)
        vec3 R = reflect(-V, N);
        R.y = max(R.y, 0.005);
        float rJitter = hash12(gl_FragCoord.xy);
        vec3 reflCol = evalWaterSky(
          normalize(R), uTime, uTravelZ,
          uSunDir, uSunCol, uSkyZenith, uSkyHorizon,
          uCloudCover, uCloudDensity, uCloudScale, uCloudTop,
          uCloudDark, uCirrus, uLightning, uStarVis,
          uPortalPos, uPortalOpen, uAccent,
          false, rJitter
        );

        // True wave-rippled planar 3D reflections of pylons, beacons, coastal mountains & waterspout
        if (uHasRefl > 0.5) {
          vec4 rClip = uReflVP * vec4(vWorldPos.x, uSeaLevel, vWorldPos.z, 1.0);
          if (rClip.w > 0.001) {
            vec2 rUv = (rClip.xy / rClip.w) * 0.5 + 0.5;
            vec2 rDistort = vec2(N.x, N.z * 0.55) * (0.048 + 0.042 * (1.0 - ndv));
            vec2 sUv = rUv + rDistort;
            if (sUv.x > 0.002 && sUv.x < 0.998 && sUv.y > 0.002 && sUv.y < 0.998) {
              vec4 rTex = texture2D(uReflMap, sUv);
              float edgeFade = smoothstep(0.0, 0.04, min(min(sUv.x, 1.0 - sUv.x), min(sUv.y, 1.0 - sUv.y)));
              float rCov = clamp(rTex.a * edgeFade, 0.0, 1.0);
              // rTex.rgb is premultiplied by alpha in the cleared (0,0,0,0) reflection target
              reflCol = reflCol * (1.0 - rCov) + rTex.rgb * edgeFade * 0.92;
            }
          }
        }

        // Deep water Beer-Lambert body + sun-backlit subsurface scattering on thin crests
        float crestHeight = clamp((w0.x / max(uWaveHeight, 0.2)) * 0.44 + vSwellH * 0.24, 0.0, 1.0);
        float sunBack = pow(max(dot(V, -uSunDir), 0.0), 3.0) * pow(crestHeight, 1.65) * cloudShadow;
        float upScatter = pow(max(dot(N, vec3(0.0, 1.0, 0.0)), 0.0), 2.0) * crestHeight;
        float sunLuma = dot(uSunCol, vec3(0.3, 0.5, 0.2));

        vec3 refrCol = uWaterDeep * (0.65 + 0.35 * cloudShadow)
                     + uWaterSSS * (0.26 * upScatter + sunBack * (0.85 + 0.45 * sunLuma));

        // 1. Underwater fish schools swimming alongside you + giant deep manta-ray shadows
        //    Refracted by surface wave normals (N.xz) so they bend & shimmer authentically beneath the swells
        float nearUnderwater = (1.0 - smoothstep(14.0, 95.0, dist)) * (1.0 - fresnel * 0.72);
        if (uFishAmt > 0.01 && nearUnderwater > 0.01) {
          // Camera-relative swimming fish schools pacing alongside the flight path (left & right pods)
          vec2 camRel = vWorldPos.xz - cameraPosition.xz + N.xz * 2.2;
          float fishShadow = 0.0;
          float fishWake = 0.0;

          // Only evaluate school loop inside the flanking corridor where the pods swim
          if (abs(camRel.x) < 28.0 && camRel.y < -4.0 && camRel.y > -78.0) {
            for (int f = 0; f < 14; f++) {
              float fi = float(f);
              float side = mod(fi, 2.0) < 0.5 ? -1.0 : 1.0;
              float podIdx = floor(fi * 0.5);
              float sway = sin(uTime * 0.75 + fi * 1.13) * 2.8 + sin(uTime * 0.32 + side * 2.0) * 3.5;
              // Staggered organic V/ribbon school formation pacing slightly ahead/beside camera
              float fx = side * (6.2 + podIdx * 2.1 + fract(fi * 0.37) * 2.5) + sway;
              float fz = -12.0 - podIdx * 6.8 - fract(fi * 0.61) * 7.5 + sin(uTime * 0.9 + fi) * 3.2;
              vec2 fp = camRel - vec2(fx, fz);
              float len = 1.65 + 0.85 * fract(fi * 0.43);
              float wid = 0.36 + 0.16 * fract(fi * 0.29);
              float sh = fishSilhouette(fp, len, wid, fi * 1.7, uTime);
              fishShadow = max(fishShadow, sh);
              // Faint bioluminescent wake trailing behind each swimming fish
              float wDist = length(vec2(fp.x * 2.8, fp.y - len * 1.6));
              fishWake = max(fishWake, exp(-wDist * wDist * 0.28) * smoothstep(0.0, 2.5, fp.y));
            }
          }

          // Deep ocean giant manta-ray shadows drifting in ocean-world space
          vec2 mantaUv = wuv + N.xz * 4.2 + vec2(0.0, uTime * 3.4);
          vec2 mCell = floor(mantaUv / vec2(64.0, 82.0));
          vec2 mLocal = mod(mantaUv, vec2(64.0, 82.0)) - vec2(32.0, 41.0);
          float mHash = hash12(mCell + vec2(7.3, 19.1));
          float manta = 0.0;
          if (mHash > 0.32) {
            vec2 mOff = (vec2(hash12(mCell + 1.1), hash12(mCell + 2.7)) - 0.5) * vec2(26.0, 34.0);
            float mAng = (mHash - 0.65) * 0.7;
            float mc = cos(mAng), ms = sin(mAng);
            vec2 mp = mat2(mc, -ms, ms, mc) * (mLocal - mOff);
            manta = mantaSilhouette(mp, mHash * 12.0, uTime) * 0.82;
          }

          float creatureMask = clamp(max(fishShadow, manta) * uFishAmt * nearUnderwater, 0.0, 1.0);
          // Crisp dark underwater silhouette + subtle dorsal teal sheen
          refrCol = mix(refrCol, uWaterDeep * 0.08, creatureMask * 0.90);
          refrCol += uWaterSSS * fishShadow * 0.34 * uFishAmt * nearUnderwater;
          // At night / bioluminescent water, swimming fish kick up glowing cyan trails!
          if (uBiolum > 0.05) {
            vec3 wakeCol = vec3(0.06, 1.05, 1.45);
            refrCol += wakeCol * (fishWake * 0.55 + manta * 0.32) * uBiolum * uFishAmt * nearUnderwater;
          }
        }

        // 2. Soft marbled underwater bioluminescent plankton currents (3D jellyfish are real submerged meshes)
        if (uJellyAmt > 0.01 && nearUnderwater > 0.01) {
          vec2 jUv = wuv + N.xz * 2.1;
          float bloom1 = fbm2(jUv * 0.042 + vec2(uTime * 0.03, -uTime * 0.02));
          float bloom2 = fbm2(jUv * 0.11 - vec2(bloom1 * 1.4, uTime * 0.04));
          float plankton = smoothstep(0.54, 0.86, bloom1 * 0.55 + bloom2 * 0.45);
          vec3 plankCol = mix(vec3(0.04, 0.78, 1.05), vec3(0.18, 0.98, 0.72), bloom2);
          refrCol += plankCol * plankton * 0.36 * uJellyAmt * nearUnderwater;
        }

        // Additional portal backlight when portal is open
        if (uPortalOpen > 0.01) {
          vec3 Lp = normalize(uPortalPos - vWorldPos);
          float pBack = pow(max(dot(V, -Lp), 0.0), 3.0) * pow(crestHeight, 1.8);
          refrCol += uWaterSSS * pBack * 1.2 * uPortalOpen;
        }

        vec3 col = mix(refrCol, reflCol, fresnel);

        // Crisp GGX sun glitter path (modulated by wind slicks & cloud shadows)
        float sharpRough = mix(0.055, 0.018, slickMask);
        float broadRough = mix(0.24, 0.10, slickMask);
        float specSharp = ggxSpec(N, V, uSunDir, sharpRough);
        float specBroad = ggxSpec(N, V, uSunDir, broadRough);
        col += uSunCol * (specSharp * 0.62 + specBroad * 0.22) * cloudShadow;

        // Local physical point-light pool & directional GGX specular on the water right beneath/around the portal
        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          vec3 Lp = toP / max(pDist, 0.001);
          float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0011);
          float pNdl = max(dot(N, Lp), 0.0);
          col += uAccentHot * ggxSpec(N, V, Lp, sharpRough) * (0.45 + 1.65 * pAtten) * uPortalOpen;
          col += uAccent * (ggxSpec(N, V, Lp, broadRough) * 0.55 + pNdl * 1.45) * pAtten * uPortalOpen;
        }

        // Multi-layer lacy foam: steep breaking whitecaps + wind-aligned Langmuir foam veins
        float foamCell = fbm2(windUv * vec2(0.75, 1.35) + vec2(uTime * 0.22, -uTime * 0.14));
        float fineLace = fbm2(windUv * vec2(2.6, 4.2) + vec2(foamCell * 1.6, uTime * 0.18));
        float whitecap = smoothstep(0.44, 0.84, w0.y * 1.95 + foamCell * 0.42);
        // Wind-sheared Langmuir bubble streaks stretched along wind axis
        float langmuir = smoothstep(0.62, 0.88, fbm2(windUv * vec2(0.09, 0.68) + vec2(foamCell * 0.8, 0.0)))
                       * smoothstep(0.45, 0.8, fineLace) * 0.22;
        float foamMask = clamp((whitecap * (0.45 + 0.75 * fineLace) + langmuir) * uFoamLevel * detailAtten, 0.0, 0.88);

        vec3 foamTint = mix(uSkyHorizon * 0.78 + vec3(0.22), uSunCol * 0.58 + vec3(0.28), 0.42 * cloudShadow);
        col = mix(col, foamTint, foamMask * 0.80);

        // Churning white-water splash & foam collars right where the 18 beacon pylons pierce the ocean surface
        float pylonFoamAlpha = 0.0;
        if (uPylonVis > 0.5 && dist < 320.0) {
          for (int i = 0; i < 18; i++) {
            vec4 py = uPylons[i];
            float pyAlpha = smoothstep(-538.0, -425.0, py.y);
            if (pyAlpha < 0.005) continue;
            vec2 rel = vWorldPos.xz - py.xy;
            float rad = py.z;
            float maxR = rad * 3.2;
            if (dot(rel, rel) > maxR * maxR) continue;
            float dRing = length(rel);
            float ringEnv = smoothstep(rad * 2.2, rad * 1.0, dRing) * smoothstep(rad * 0.5, rad * 0.95, dRing) * 0.6;
            float splashFoam = ringEnv * smoothstep(0.18, 0.72, foamCell * 0.55 + fineLace * 0.45 + 0.28) * pyAlpha;
            col = mix(col, foamTint * 1.18, clamp(splashFoam * 0.90, 0.0, 0.90));
            pylonFoamAlpha = max(pylonFoamAlpha, splashFoam * 0.72);
          }
        }

        // Electric cyan-teal bioluminescent crest & foam glow (active in Midnight Bioluminescence)
        if (uBiolum > 0.01) {
          float bioSpark = smoothstep(0.35, 0.82, fineLace);
          float bioMask = clamp((whitecap * 1.15 + langmuir * 0.7) * (0.45 + 0.85 * bioSpark), 0.0, 1.0) * detailAtten * uBiolum;
          vec3 bioCol = mix(vec3(0.04, 0.95, 1.35), vec3(0.35, 1.55, 1.45), bioSpark);
          col += bioCol * bioMask * 1.35;
        }

        // Seamless horizon aerial perspective matching the atmospheric sky
        float fog = smoothstep(170.0, 540.0, dist);
        vec3 horizonDir = normalize(vec3(vWorldPos.x - cameraPosition.x, 0.018, vWorldPos.z - cameraPosition.z));
        vec3 fogCol = evalWaterAtmosphere(
          horizonDir, uTime, uTravelZ, uSunDir, uSunCol, uSkyZenith, uSkyHorizon,
          uCirrus, uStarVis, uPortalPos, uPortalOpen, uAccent
        );
        col = mix(col, fogCol, fog);

        // Water translucency: clear enough at near/mid angles to reveal deep submerged pylon shafts & glacial keels fading into the abyss
        float waterAlpha = clamp(0.14 + fresnel * 0.64 + foamMask * 0.82 + pylonFoamAlpha + fog * 0.95 + smoothstep(135.0, 290.0, dist) * 0.42, 0.0, 1.0);
        gl_FragColor = vec4(col, waterAlpha);
      }
    `,
  });
  const ocean = new Mesh(oceanGeo, oceanMat);
  ocean.renderOrder = 2;
  scene.add(ocean);

  // 3. Sculpted flooded ocean beacon pylons rising from the waves (no arches)
  function createOceanRuins() {
    const group = new Object3D();
    const dummy = new Object3D();

    // Sculpted brutalist offshore monolith pylon: deep submerged foundation shaft (t < 0.38),
    // stepped breakwater plinth near waterline (t ~ 0.42), tapered fluted shaft, collar ribs, and notched crown
    // Ancient monolith slab: y in [-0.5, 0.5] spans from deep underwater to the crown (waterline near t = 0.3)
    const segGeo = new BoxGeometry(1, 1, 1, 4, 40, 4);
    const sp = segGeo.attributes.position;
    for (let v = 0; v < sp.count; v++) {
      let x = sp.getX(v), y = sp.getY(v), z = sp.getZ(v);
      const t = y + 0.5;
      const ax = Math.abs(x), az = Math.abs(z);
      if (ax > 0.42 && az > 0.42) {
        x *= 0.94;
        z *= 0.94;
      }
      const taper = 1.0 - t * 0.14;
      let band = 1.0;
      for (const bt of [0.46, 0.62, 0.8]) {
        if (Math.abs(t - bt) < 0.012) band = 0.955;
      }
      x *= taper * band;
      z *= taper * band;
      sp.setXYZ(v, x, y, z);
    }
    segGeo.computeVertexNormals();

    const records = [];
    const glowCards = [];
    const zMin = -540, zMax = 35, zSpan = zMax - zMin;

    // 14 monoliths, half-sunk and slightly leaning, kept well clear of the flight path
    for (let p = 0; p < 14; p++) {
      const side = (p % 2 === 0 ? -1 : 1);
      const isNear = (p % 4 < 2);
      const px = side * (isNear ? (30 + Math.random() * 28) : (65 + Math.random() * 55));
      const pz = zMin + ((p + 0.5) / 14) * zSpan + (Math.random() - 0.5) * 22;
      const aboveH = isNear ? (22 + Math.random() * 40) : (30 + Math.random() * 55);
      const subDepth = 24.0;
      const totalH = aboveH + subDepth;
      const w = isNear ? (7.0 + Math.random() * 3.0) : (9.0 + Math.random() * 5.0);
      const pivotY = -5.8;
      const localCenterY = (aboveH - subDepth) * 0.5;
      const tiltZSeed = (Math.random() - 0.5) * 2.0;
      const tiltXSeed = (Math.random() - 0.5) * 1.6;
      const yawY = (Math.random() - 0.5) * 1.4;
      const scatterX = side * Math.random() * 10.0;
      const seed = 200 + p * 7.3;

      records.push({ x: px, y: pivotY, z: pz, sx: w, sy: totalH, sz: w * 0.42, localCenterY, tiltZSeed, tiltXSeed, yawY, scatterX, seed });
      glowCards.push({ px, py: pivotY, pz, lx: 0, ly: aboveH * 0.62, lz: w * 0.22, size: 6.0 + Math.random() * 3.0, tiltZSeed, tiltXSeed, yawY, scatterX, seed });
    }

    const instMesh = new InstancedMesh(segGeo, null, records.length);
    instMesh.frustumCulled = false;
    const aPos = new Float32Array(records.length * 4);   // x, pivotY, z, localCenterY
    const aScale = new Float32Array(records.length * 4); // sx, sy, sz, scatterX
    const aRot = new Float32Array(records.length * 4);   // tiltZSeed, tiltXSeed, yawY, seed
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      aPos[i * 4] = rec.x; aPos[i * 4 + 1] = rec.y; aPos[i * 4 + 2] = rec.z; aPos[i * 4 + 3] = rec.localCenterY;
      aScale[i * 4] = rec.sx; aScale[i * 4 + 1] = rec.sy; aScale[i * 4 + 2] = rec.sz; aScale[i * 4 + 3] = rec.scatterX;
      aRot[i * 4] = rec.tiltZSeed; aRot[i * 4 + 1] = rec.tiltXSeed; aRot[i * 4 + 2] = rec.yawY; aRot[i * 4 + 3] = rec.seed;
      dummy.position.set(0, 0, 0); dummy.updateMatrix();
      instMesh.setMatrixAt(i, dummy.matrix);
    }
    segGeo.setAttribute("aPos", new InstancedBufferAttribute(aPos, 4));
    segGeo.setAttribute("aScale", new InstancedBufferAttribute(aScale, 4));
    segGeo.setAttribute("aRot", new InstancedBufferAttribute(aRot, 4));

    const mat = new ShaderMaterial({
      transparent: true,
      depthWrite: true,
      uniforms: {
        uTime: { value: 0 },
        uTravelZ: { value: 0 },
        uSeaLevel: { value: -5.6 },
        uPylonTilt: { value: 0.18 },
        uPylonScatter: { value: 0.65 },
        uSunDir: { value: new Vector3(0.36, 0.14, -0.92).normalize() },
        uSunCol: { value: new Color(2.4, 1.42, 0.70) },
        uSkyHorizon: { value: new Color(0.68, 0.44, 0.28) },
        uSkyZenith: { value: new Color(0.05, 0.15, 0.34) },
        uAccent: { value: new Color(1.45, 0.72, 0.16) },
        uWaterDeep: { value: new Color(0.005, 0.024, 0.055) },
        uPortalPos: { value: new Vector3(0, 0, -290) },
        uPortalOpen: { value: 0 },
        uPortalCol: { value: new Color(1.45, 0.72, 0.16) },
        uClipBelow: { value: 0.0 },
        ...skyBehindU,
      },
      vertexShader: /* glsl */ `
        attribute vec4 aPos;
        attribute vec4 aScale;
        attribute vec4 aRot;
        uniform float uTravelZ;
        uniform float uPylonTilt;
        uniform float uPylonScatter;
        varying vec3 vNormal;
        varying vec3 vWorldPos;
        varying vec3 vLocalPos;
        varying vec3 vObjPos;
        flat varying float vSeed;
        varying float vDist;
        varying float vZ;

        mat3 rotX(float a) { float c = cos(a), s = sin(a); return mat3(1,0,0, 0,c,s, 0,-s,c); }
        mat3 rotY(float a) { float c = cos(a), s = sin(a); return mat3(c,0,-s, 0,1,0, s,0,c); }
        mat3 rotZ(float a) { float c = cos(a), s = sin(a); return mat3(c,s,0, -s,c,0, 0,0,1); }

        void main() {
          float z = mod(aPos.z + uTravelZ + 540.0, 575.0) - 540.0;
          mat3 R = rotZ(aRot.x * uPylonTilt) * rotX(aRot.y * uPylonTilt) * rotY(aRot.z * (0.35 + 0.65 * uPylonScatter));
          // Full constant height — fade in smoothly from the distant horizon fog instead of rising/popping!
          // Broken crown: a sloped fracture plane per monolith, flattening everything above it
          vec3 pos = position;
          vec3 nrm = normal;
          float h1 = fract(sin(aRot.w * 12.9898) * 43758.5453);
          float h2 = fract(sin(aRot.w * 78.233) * 43758.5453);
          vec2 slope = vec2(h1 - 0.5, h2 - 0.5) * 0.5;
          float cut = 0.36 + 0.08 * h1 + dot(pos.xz, slope);
          if (pos.y > cut) {
            pos.y = cut;
            nrm = normalize(vec3(-slope.x, 1.0, -slope.y));
          }
          vec3 lp = pos * aScale.xyz;
          vec3 pivoted = lp + vec3(0.0, aPos.w, 0.0);
          float xPos = aPos.x + aScale.w * uPylonScatter;
          if (abs(xPos) < 24.0) xPos = sign(aPos.x) * 24.0;
          vec3 wp = vec3(xPos, aPos.y, z) + R * pivoted;
          vNormal = normalize(R * (nrm / aScale.xyz));
          vWorldPos = wp;
          vLocalPos = pos;
          vObjPos = lp;
          vSeed = aRot.w;
          vDist = length(wp.xz - cameraPosition.xz);
          vZ = z;
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uSeaLevel;
        uniform vec3 uSunDir;
        uniform vec3 uSunCol;
        uniform vec3 uSkyHorizon;
        uniform vec3 uSkyZenith;
        uniform vec3 uAccent;
        uniform vec3 uWaterDeep;
        uniform vec3 uPortalPos;
        uniform float uPortalOpen;
        uniform vec3 uPortalCol;
        uniform float uClipBelow;
        varying vec3 vNormal;
        varying vec3 vWorldPos;
        varying vec3 vLocalPos;
        varying vec3 vObjPos;
        flat varying float vSeed;
        varying float vDist;
        varying float vZ;
        ${NOISE_GLSL}
        ${WATER_HAZE_GLSL}
        ${SKY_BEHIND_GLSL}
        void main() {
          if (uClipBelow > 0.5 && vWorldPos.y < uSeaLevel - 0.35) discard;
          float farAlpha = smoothstep(-538.0, -425.0, vZ);
          if (farAlpha < 0.005) discard;
          // Fully hazed while fading in, so a monolith appears out of the haze instead of as a see-through ghost
          float farHaze = smoothstep(-440.0, -320.0, vZ);
          vec3 baseN = normalize(vNormal);
          vec3 V = normalize(cameraPosition - vWorldPos);
          float aboveWater = vWorldPos.y - uSeaLevel;

          // Object-locked weathered concrete/basalt seams & sea-salt micro-bump (zero texture swimming!)
          vec3 tp = vObjPos * 0.28 + vec3(vSeed * 0.13);
          float n1 = fbm3(tp);
          float n2 = fbm3(tp * 3.4);
          float panelLine = 0.0;
          float eps = 0.08;
          vec3 g = vec3(
            fbm3(tp + vec3(eps, 0.0, 0.0)) - n1,
            fbm3(tp + vec3(0.0, eps, 0.0)) - n1,
            fbm3(tp + vec3(0.0, 0.0, eps)) - n1
          ) / eps;
          vec3 N = normalize(baseN - (g - baseN * dot(g, baseN)) * 0.18);

          // Weathered dark basalt/concrete + sea-algae tint & glossy wet splash zone near base
          float wet = 1.0 - smoothstep(0.0, 5.5, aboveWater);
          float algae = (1.0 - smoothstep(0.0, 3.2, aboveWater)) * smoothstep(0.35, 0.78, n2);
          vec3 stone = mix(vec3(0.05, 0.05, 0.055), vec3(0.13, 0.125, 0.12), smoothstep(0.28, 0.76, n1 * 0.7 + n2 * 0.3));
          stone = mix(stone, vec3(0.035, 0.075, 0.065), algae * 0.65);
          stone *= (1.0 - panelLine * 0.38) * mix(1.0, 0.44, wet);

          float ndl = max(dot(N, uSunDir), 0.0);
          vec3 H = normalize(V + uSunDir);
          float spec = pow(max(dot(N, H), 0.0), mix(28.0, 96.0, wet)) * mix(0.25, 0.95, wet);
          float rim = pow(1.0 - max(dot(N, V), 0.0), 3.2);
          vec3 amb = mix(uSkyHorizon * 0.42, uSkyZenith * 0.55, clamp(N.y * 0.5 + 0.5, 0.0, 1.0));
          vec3 col = stone * (amb + uSunCol * 0.72 * ndl) + uSunCol * spec * 0.52 + uSkyHorizon * rim * 0.24;

          // Local point-light illumination on weathered ocean pylons facing the portal
          if (uPortalOpen > 0.01) {
            vec3 toP = uPortalPos - vWorldPos;
            float pDist = length(toP);
            vec3 pDir = toP / max(pDist, 0.001);
            float pLit = max(dot(N, pDir), 0.0);
            float pSpec = pow(max(dot(N, normalize(pDir + V)), 0.0), mix(24.0, 72.0, wet)) * mix(0.45, 1.25, wet) * step(0.0, dot(N, pDir));
            float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0012);
            col += (stone * 2.8 * pLit + vec3(pSpec * 1.2)) * uPortalCol * pAtten * uPortalOpen;
          }

          // Carved glyph channel down the broad faces: a glowing groove broken into rune-like dashes
          float tH = vLocalPos.y + 0.5;
          float seamW = fwidth(vLocalPos.x) * 1.5 + 1e-4;
          float seam = (1.0 - smoothstep(0.045, 0.045 + seamW, abs(vLocalPos.x))) * clamp(0.045 / seamW, 0.0, 1.0);
          float face = step(0.45, abs(vLocalPos.z) * 2.0);
          float runeCell = floor(tH * 26.0);
          float runeGap = step(0.22, fract(sin(runeCell * 17.13 + vSeed) * 43758.5453));
          float tick = (1.0 - smoothstep(0.14, 0.14 + seamW, abs(vLocalPos.x))) * step(0.82, fract(tH * 26.0)) * step(0.6, fract(sin(runeCell * 7.7 + vSeed) * 9631.3));
          float glyph = max(seam * runeGap, tick) * face * smoothstep(0.31, 0.34, tH) * smoothstep(0.86, 0.8, tH);
          float pulse = 0.8 + 0.2 * sin(uTime * 1.3 + vSeed + tH * 6.0);
          col += vec3(3.6, 1.45, 0.4) * glyph * pulse * smoothstep(0.2, 1.4, aboveWater);

          // Broken organic sea-spray & foam collar + dark wet waterline contact shadow (zero hard cyan cutoff!)
          float fN1 = fbm2(vObjPos.xz * 0.55 + vec2(uTime * 0.35, -uTime * 0.25));
          float fN2 = fbm2(vObjPos.xy * 1.2 + vec2(fN1 * 2.0, uTime * 0.55));
          float waveWaterline = aboveWater + (fN1 - 0.5) * 1.1;
          float contactAO = smoothstep(-0.2, 2.8, waveWaterline) * 0.62 + 0.38;
          col *= contactAO;

          float splashH = 0.3 + fN1 * 1.1;
          float foamCollar = smoothstep(splashH, 0.05, waveWaterline) * smoothstep(-0.45, 0.20, waveWaterline) * smoothstep(0.38, 0.78, fN2);
          vec3 foamCol = mix(uSkyHorizon * 0.68 + vec3(0.18), uSunCol * 0.35 + vec3(0.24), 0.35);
          col = mix(col, foamCol, clamp(foamCollar * 0.4, 0.0, 0.4));

          // Visible submerged shaft with turquoise underwater light absorption, rippling sun caustics & smooth depth fade-out
          float subBlend = smoothstep(0.35, -1.2, waveWaterline);
          float depth = max(-waveWaterline, 0.0);
          float atten = exp(-depth * 0.45) * smoothstep(7.0, 0.0, depth);
          float caust = pow(fbm2(vObjPos.xz * 0.55 + vec2(uTime * 0.42, vObjPos.y * 0.22 - uTime * 0.28)), 2.0) * 1.4;
          vec3 subLit = stone * vec3(0.26, 0.72, 0.86) * (0.55 + 0.85 * ndl + caust * 0.75) + uSunCol * vec3(0.08, 0.24, 0.30) * caust * 0.55;
          vec3 subCol = mix(uWaterDeep * 0.65, uWaterDeep + subLit * 0.18, atten);
          col = mix(col, subCol, subBlend);

          float fog = max(smoothstep(170.0, 520.0, vDist), 1.0 - farHaze) * (1.0 - subBlend);
          col = mix(col, skyBehind(-V, waterHaze(-V, uSunDir, uSunCol, uSkyHorizon, uSkyZenith)), fog);
          float subFade = mix(1.0, smoothstep(9.0, 0.5, depth), subBlend);
          gl_FragColor = vec4(col, farAlpha * subFade);
        }
      `,
    });
    instMesh.material = mat;
    instMesh.renderOrder = 1;
    group.add(instMesh);

    // Companion volumetric glow halos locked to the tilted pylon crowns
    const gGeo = new PlaneGeometry(1, 1);
    const gMesh = new InstancedMesh(gGeo, null, glowCards.length);
    gMesh.frustumCulled = false;
    const gPos = new Float32Array(glowCards.length * 4);   // px, py, pz, size
    const gLocal = new Float32Array(glowCards.length * 4); // lx, ly, lz, scatterX
    const gRot = new Float32Array(glowCards.length * 4);   // tiltZSeed, tiltXSeed, yawY, seed
    for (let i = 0; i < glowCards.length; i++) {
      const c = glowCards[i];
      gPos[i * 4] = c.px; gPos[i * 4 + 1] = c.py; gPos[i * 4 + 2] = c.pz; gPos[i * 4 + 3] = c.size;
      gLocal[i * 4] = c.lx; gLocal[i * 4 + 1] = c.ly; gLocal[i * 4 + 2] = c.lz; gLocal[i * 4 + 3] = c.scatterX;
      gRot[i * 4] = c.tiltZSeed; gRot[i * 4 + 1] = c.tiltXSeed; gRot[i * 4 + 2] = c.yawY; gRot[i * 4 + 3] = c.seed;
      dummy.position.set(0, 0, 0); dummy.updateMatrix();
      gMesh.setMatrixAt(i, dummy.matrix);
    }
    gGeo.setAttribute("aGPos", new InstancedBufferAttribute(gPos, 4));
    gGeo.setAttribute("aGLocal", new InstancedBufferAttribute(gLocal, 4));
    gGeo.setAttribute("aGRot", new InstancedBufferAttribute(gRot, 4));
    const gMat = new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uTravelZ: { value: 0 },
        uPylonTilt: { value: 0.18 },
        uPylonScatter: { value: 0.65 },
        uAccent: { value: new Color(1.45, 0.72, 0.16) },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aGPos;
        attribute vec4 aGLocal;
        attribute vec4 aGRot;
        uniform float uTravelZ;
        uniform float uPylonTilt;
        uniform float uPylonScatter;
        varying vec2 vUv;
        varying float vFade;
        flat varying float vSeed;

        mat3 rotX(float a) { float c = cos(a), s = sin(a); return mat3(1,0,0, 0,c,s, 0,-s,c); }
        mat3 rotY(float a) { float c = cos(a), s = sin(a); return mat3(c,0,-s, 0,1,0, s,0,c); }
        mat3 rotZ(float a) { float c = cos(a), s = sin(a); return mat3(c,s,0, -s,c,0, 0,0,1); }

        void main() {
          vUv = uv;
          vSeed = aGRot.w;
          float z = mod(aGPos.z + uTravelZ + 540.0, 575.0) - 540.0;
          float appear = smoothstep(-440.0, -320.0, z) * (1.0 - smoothstep(-18.0, 10.0, z));
          mat3 R = rotZ(aGRot.x * uPylonTilt) * rotX(aGRot.y * uPylonTilt) * rotY(aGRot.z * (0.35 + 0.65 * uPylonScatter));
          float xPos = aGPos.x + aGLocal.w * uPylonScatter;
          if (abs(xPos) < 24.0) xPos = sign(aGPos.x) * 24.0;
          vec3 center = vec3(xPos, aGPos.y, z) + R * aGLocal.xyz;
          // Pulled toward the camera so the card never cuts into its own monolith
          center += normalize(cameraPosition - center) * aGPos.w * 1.2;
          vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
          vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
          vec3 wp = center + (camRight * position.x + camUp * position.y) * aGPos.w;
          // Dimmed by the same distance haze as the monolith's glyphs
          vFade = appear * (1.0 - smoothstep(170.0, 520.0, length(center.xz - cameraPosition.xz)) * 0.85);
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform vec3 uAccent;
        varying vec2 vUv;
        varying float vFade;
        flat varying float vSeed;
        void main() {
          vec2 p = vUv * 2.0 - 1.0;
          float r2 = dot(p, p);
          if (r2 > 1.0) discard;
          float halo = (exp(-r2 * 4.5) * 0.45 + exp(-r2 * 16.0) * 0.55) * smoothstep(1.0, 0.2, r2);
          float pulse = 0.62 + 0.38 * sin(uTime * 2.1 + vSeed);
          float pulse2 = 0.75 + 0.25 * sin(uTime * 1.3 + vSeed);
          gl_FragColor = vec4(vec3(2.4, 1.0, 0.3) * halo * pulse2 * vFade * 0.22, 1.0);
        }
      `,
    });
    gMesh.material = gMat;
    gMesh.renderOrder = 3;
    group.add(gMesh);

    return {
      mesh: group,
      records,
      getScatter: () => mat.uniforms.uPylonScatter.value,
      setClipBelow(flag) {
        mat.uniforms.uClipBelow.value = flag ? 1.0 : 0.0;
        gMesh.visible = !flag;
      },
      applyMood(sunDir, sunCol, skyHorizon, skyZenith, accent, seaLevel, waterDeep, pylonTilt, pylonScatter) {
        mat.uniforms.uSunDir.value.copy(sunDir);
        mat.uniforms.uSunCol.value.copy(sunCol);
        mat.uniforms.uSkyHorizon.value.copy(skyHorizon);
        mat.uniforms.uSkyZenith.value.copy(skyZenith);
        mat.uniforms.uAccent.value.copy(accent);
        mat.uniforms.uSeaLevel.value = seaLevel;
        mat.uniforms.uWaterDeep.value.copy(waterDeep);
        mat.uniforms.uPylonTilt.value = pylonTilt;
        mat.uniforms.uPylonScatter.value = pylonScatter;
        gMat.uniforms.uAccent.value.copy(accent);
        gMat.uniforms.uPylonTilt.value = pylonTilt;
        gMat.uniforms.uPylonScatter.value = pylonScatter;
      },
      update(ctx) {
        mat.uniforms.uTime.value = ctx.time;
        mat.uniforms.uTravelZ.value = ctx.travelZ;
        if (mat.uniforms.uPortalPos) {
          mat.uniforms.uPortalPos.value.copy(ctx.portalPos);
          mat.uniforms.uPortalOpen.value = ctx.portalOpen;
          if (ctx.portalColor && mat.uniforms.uPortalCol) mat.uniforms.uPortalCol.value.copy(ctx.portalColor);
        }
        gMat.uniforms.uTime.value = ctx.time;
        gMat.uniforms.uTravelZ.value = ctx.travelZ;
      },
    };
  }

  // 4. Distant dramatic 3D raymarched volumetric storm waterspout — ALWAYS anchored far out on the horizon
  function createWaterspout() {
    const geo = new BoxGeometry(2, 1, 2);
    geo.translate(0, 0.5, 0);
    const mat = new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: BackSide,
      uniforms: {
        uTime: { value: 0 },
        uTravelZ: { value: 0 },
        uSeaLevel: { value: -6.3 },
        uSunDir: { value: new Vector3(-0.45, 0.28, -0.84).normalize() },
        uSunCol: { value: new Color(1.15, 1.26, 1.40) },
        uSkyHorizon: { value: new Color(0.18, 0.23, 0.28) },
        uSkyZenith: { value: new Color(0.05, 0.15, 0.34) },
        ...skyBehindU,
        uCloudDark: { value: new Color(0.045, 0.065, 0.095) },
      },
      vertexShader: /* glsl */ `
        uniform float uTime;
        uniform float uTravelZ;
        uniform float uSeaLevel;
        varying vec3 vWorldPos;
        varying vec3 vBasePos;
        varying vec3 vDims; // halfW, height, cycle
        varying float vFade;
        void main() {
          // Keep waterspout perpetually far out on the horizon (z in [-430, -300]), drifting slowly laterally
          float driftPhase = uTime * 0.045 + uTravelZ * 0.0004;
          // Keeps clear of the centre without the 96-unit jump a hard sign() caused when crossing it
          float bx = sin(driftPhase) * 145.0 + 48.0 * clamp(sin(driftPhase) * 3.0, -1.0, 1.0);
          float bz = -365.0 + cos(driftPhase * 0.7) * 55.0;
          vec3 basePos = vec3(bx, uSeaLevel - 1.5, bz);
          float halfW = 68.0;
          float height = 390.0;
          vec3 wp = basePos + vec3(position.x * halfW, position.y * height, position.z * halfW);
          vWorldPos = wp;
          vBasePos = basePos;
          vDims = vec3(halfW, height, 1.0);
          vFade = 1.0;
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform vec3 uSunDir;
        uniform vec3 uSunCol;
        uniform vec3 uSkyHorizon;
        uniform vec3 uSkyZenith;
        uniform vec3 uCloudDark;
        uniform mat4 projectionMatrix;
        varying vec3 vWorldPos;
        varying vec3 vBasePos;
        varying vec3 vDims;
        varying float vFade;
        ${NOISE_GLSL}
        ${WATER_HAZE_GLSL}
        ${SKY_BEHIND_GLSL}
        void main() {
          if (vFade < 0.005) discard;
          float halfW = vDims.x;
          float height = vDims.y;
          vec3 rdW = normalize(vWorldPos - cameraPosition);
          vec3 rel = cameraPosition - vBasePos;
          vec3 ro = vec3(rel.x / halfW, rel.y / height, rel.z / halfW);
          vec3 rd = vec3(rdW.x / halfW, rdW.y / height, rdW.z / halfW);

          vec3 inv = 1.0 / (rd + vec3(1e-7));
          vec3 t0 = (vec3(-1.0, 0.0, -1.0) - ro) * inv;
          vec3 t1 = (vec3(1.0, 1.0, 1.0) - ro) * inv;
          float ta = max(max(max(min(t0.x, t1.x), min(t0.y, t1.y)), min(t0.z, t1.z)), 0.0);
          float tb = min(min(max(t0.x, t1.x), max(t0.y, t1.y)), max(t0.z, t1.z));
          if (tb <= ta) discard;

          const int STEPS = 32;
          float dt = (tb - ta) / float(STEPS);
          float jitter = hash12(gl_FragCoord.xy);
          vec3 accum = vec3(0.0);
          float trans = 1.0;
          float tau = 0.0;
          // Where the column becomes half opaque: its depth, so monoliths behind it don't punch through
          float tSurf = tb;

          for (int i = 0; i < STEPS; i++) {
            float t = ta + (float(i) + jitter) * dt;
            vec3 q = ro + rd * t; // x,z in [-1,1], y in [0,1]
            float h = q.y;
            vec2 bend = vec2(sin(h * 4.2 + uTime * 0.42) * 0.20, cos(h * 3.1 - uTime * 0.35) * 0.14) * smoothstep(0.0, 0.85, h);
            vec2 relXZ = q.xz - bend;
            float r = length(relXZ);

            // Slender twisting condensation funnel all the way down (no smooth bottom trumpet!)
            float funnelR = 0.09 + 0.22 * pow(h, 1.4) + 0.65 * pow(h, 4.0);
            float sprayOuter = 0.56 * exp(-h * 7.5);
            if (r < max(funnelR * 1.85, sprayOuter)) {
              float ang = atan(relXZ.y, relXZ.x);
              float spiral = ang + h * 14.0 - uTime * 4.8;
              vec3 np = vec3(cos(spiral) * 2.1 + relXZ.x * 3.2, h * 11.0 - uTime * 1.9, sin(spiral) * 2.1 + relXZ.y * 3.2);
              float t1n = fbm3(np);
              float t2n = fbm3(np * 2.3 + vec3(t1n * 1.8));
              float wisps = smoothstep(0.26, 0.80, t1n * 0.55 + t2n * 0.45);
              float rNorm = r / max(funnelR * (0.76 + 0.52 * t1n), 0.035);
              // Wisps shade the body instead of cutting holes in it, so the funnel never breaks into pieces
              float core = exp(-rNorm * rNorm * 2.5) * mix(0.55, 1.0, wisps) * smoothstep(0.0, 0.04, h);

              // Turbulent, frayed sea-spray cascade bush swirling around the waterline base
              float baseSpray = 0.0;
              if (h < 0.24) {
                float cs = cos(uTime * 1.6 - h * 9.0), sn = sin(uTime * 1.6 - h * 9.0);
                vec2 rotXZ = mat2(cs, -sn, sn, cs) * relXZ;
                float sN1 = fbm3(vec3(rotXZ * 6.5, h * 16.0 - uTime * 2.4));
                float sN2 = fbm3(vec3(rotXZ * 13.0 + vec2(sN1 * 2.2), h * 26.0 - uTime * 3.6));
                float sprayWisps = smoothstep(0.36, 0.84, sN1 * 0.58 + sN2 * 0.42);
                float sprayRad = 0.11 + 0.24 * exp(-h * 11.0) * (0.65 + 0.70 * sN1);
                float ringMask = exp(-pow(max(r - sprayRad * 0.35, 0.0) / max(sprayRad, 0.04), 2.0));
                // Fades out before the march bound, which would otherwise cut the spray along a hard cone
                ringMask *= smoothstep(sprayOuter, sprayOuter * 0.55, r);
                float botDissolve = smoothstep(0.0, 0.038, h) * exp(-h * 12.5);
                baseSpray = botDissolve * ringMask * sprayWisps * 0.78 * smoothstep(0.24, 0.14, h);
              }

              float topBlend = smoothstep(1.0, 0.55, h);
              float dens = (core * 0.92 + baseSpray) * topBlend;

              if (dens > 0.008) {
                float stepA = 1.0 - exp(-dens * dt * 16.0);
                vec2 outDir = r > 0.001 ? relXZ / r : vec2(1.0, 0.0);
                float sideLit = clamp(dot(normalize(vec3(outDir.x, 0.18, outDir.y)), uSunDir) * 0.5 + 0.5, 0.0, 1.0);
                vec3 mistCol = mix(uCloudDark * 0.55, uSkyHorizon * 0.42 + uSunCol * 0.14, sideLit * 0.5 + baseSpray * 0.55);
                accum += trans * stepA * mistCol;
                tau += core * 0.92 * topBlend * dt * 16.0;
                if (trans >= 0.5 && trans * (1.0 - stepA) < 0.5) tSurf = t;
                trans *= (1.0 - stepA);
                if (trans < 0.04) break;
              }
            }
          }

          float opacity = 1.0 - trans;
          // Dense enough to be solid in the core; the edges keep their falloff (the march stops at 96%)
          float alpha = clamp(opacity / 0.96, 0.0, 1.0) * vFade;
          if (alpha < 0.005) discard;
          vec3 finalCol = accum / max(opacity, 0.001);
          // Darker where the column is thickest, so the core reads against the sky
          finalCol *= mix(1.0, 0.62, smoothstep(0.8, 3.2, tau));
          // Same distance haze as the mountains, so the spout sits in the scene at its real depth
          float haze = smoothstep(175.0, 530.0, length(vBasePos.xz - cameraPosition.xz));
          vec3 rdS = normalize(vBasePos - cameraPosition);
          finalCol = mix(finalCol, skyBehind(rdS, waterHaze(rdS, uSunDir, uSunCol, uSkyHorizon, uSkyZenith)), haze * 0.6);
          gl_FragColor = vec4(finalCol, alpha);
          // The box is drawn from its far side; test against the scene at the column itself instead
          vec4 clipS = projectionMatrix * viewMatrix * vec4(cameraPosition + rdW * tSurf, 1.0);
          gl_FragDepth = clamp(clipS.z / clipS.w * 0.5 + 0.5, 0.0, 1.0);
        }
      `,
    });
    const mesh = new Mesh(geo, mat);
    mesh.frustumCulled = false;
    return {
      mesh,
      applyMood(sunDir, sunCol, skyHorizon, skyZenith, cloudDark, seaLevel) {
        mat.uniforms.uSunDir.value.copy(sunDir);
        mat.uniforms.uSunCol.value.copy(sunCol);
        mat.uniforms.uSkyHorizon.value.copy(skyHorizon);
        mat.uniforms.uSkyZenith.value.copy(skyZenith);
        mat.uniforms.uCloudDark.value.copy(cloudDark);
        mat.uniforms.uSeaLevel.value = seaLevel;
      },
      update(ctx) {
        mat.uniforms.uTime.value = ctx.time;
        mat.uniforms.uTravelZ.value = ctx.travelZ;
        if (mat.uniforms.uPortalPos) {
          mat.uniforms.uPortalPos.value.copy(ctx.portalPos);
          mat.uniforms.uPortalOpen.value = ctx.portalOpen;
          if (ctx.portalColor && mat.uniforms.uPortalCol) mat.uniforms.uPortalCol.value.copy(ctx.portalColor);
        }
      },
    };
  }

  // 5. Natural eroded coastal sea mountains / Arctic fjord islands (broad foothills, basalt cliffs, snowfields, submerged shelf)
  function createIcebergs() {
    const group = new Object3D();
    const dummy = new Object3D();

    // Deterministic 2D value noise & ridged multifractal in JS for authentic eroded mountain silhouettes
    function h2(x, z, seed) {
      const n = Math.sin(x * 127.1 + z * 311.7 + seed * 74.7) * 43758.5453;
      return n - Math.floor(n);
    }
    function vn2(x, z, seed) {
      const ix = Math.floor(x), iz = Math.floor(z);
      const fx = x - ix, fz = z - iz;
      const ux = fx * fx * (3 - 2 * fx), uz = fz * fz * (3 - 2 * fz);
      const a = h2(ix, iz, seed), b = h2(ix + 1, iz, seed);
      const c = h2(ix, iz + 1, seed), d = h2(ix + 1, iz + 1, seed);
      return (a + (b - a) * ux) + ((c + (d - c) * ux) - (a + (b - a) * ux)) * uz;
    }
    function ridgedFbm(x, z, seed) {
      let sum = 0, amp = 0.52, freq = 1.0, weight = 1.0;
      for (let o = 0; o < 5; o++) {
        let n = 1.0 - Math.abs(vn2(x * freq, z * freq, seed + o * 13.7) * 2.0 - 1.0);
        n = n * n * weight;
        weight = Math.min(Math.max(n * 1.8, 0.2), 1.0);
        sum += n * amp;
        const nx = x * 0.8 - z * 0.6;
        const nz = x * 0.6 + z * 0.8;
        x = nx; z = nz;
        freq *= 2.08;
        amp *= 0.48;
      }
      return sum;
    }

    function buildMountainGeometry(archetype, segments = 44) {
      // Polar-radial heightfield disc (38x38 grid mapped to organic island massif) so slopes descend smoothly underwater!
      const geo = new PlaneGeometry(2.0, 2.0, segments, segments);
      geo.rotateX(-Math.PI / 2);
      const pos = geo.attributes.position;
      const seed = archetype * 17.3 + 3.1;

      for (let v = 0; v < pos.count; v++) {
        const x = pos.getX(v), z = pos.getZ(v);
        // Domain-warped organic island footprint (asymmetric ridge-line, not a circular cone!)
        const wx = x + (vn2(x * 1.6, z * 1.6, seed + 1.1) - 0.5) * 0.34;
        const wz = z + (vn2(x * 1.6, z * 1.6, seed + 5.7) - 0.5) * 0.34;
        // Elongated mountain ridge spine
        const spine = archetype === 0
          ? Math.hypot(wx * 0.82, wz * 1.25)
          : archetype === 1
            ? Math.hypot((wx + 0.15 * wz) * 1.15, wz * 0.85)
            : Math.min(Math.hypot((wx - 0.22) * 1.15, (wz + 0.12) * 1.25), Math.hypot((wx + 0.28) * 1.2, (wz - 0.18) * 1.15));

        // Broad coastal envelope dropping smoothly below sea level at perimeter (r -> 1)
        const falloff = Math.max(0.0, 1.0 - spine * spine * 1.15);
        const env = Math.pow(falloff, 1.45);

        // Eroded alpine ridges + concave glacial valleys
        const rNoise = ridgedFbm(wx * 1.9 + 2.1, wz * 1.9 - 1.4, seed);
        const detail = vn2(wx * 5.2, wz * 5.2, seed + 29.0) * 0.08;
        // Base descends deep below waterline (-0.58) around the outer coast so underwater shelf fades out completely before mesh border
        const h = env * (0.28 + rNoise * 0.88 + detail) - 0.58 * (1.0 - env);
        pos.setXYZ(v, x, h, z);
      }
      geo.computeVertexNormals();
      return geo;
    }

    // Mirrored instances flip their winding, so both sides are drawn
    const mat = new ShaderMaterial({
      side: DoubleSide,
      transparent: true,
      depthWrite: true,
      uniforms: {
        uTime: { value: 0 },
        uTravelZ: { value: 0 },
        uSeaLevel: { value: -4.6 },
        uSunDir: { value: new Vector3(0.42, 0.16, -0.89).normalize() },
        uSunCol: { value: new Color(1.75, 1.85, 2.05) },
        uSkyHorizon: { value: new Color(0.44, 0.56, 0.66) },
        uSkyZenith: { value: new Color(0.09, 0.16, 0.27) },
        uWaterDeep: { value: new Color(0.008, 0.022, 0.042) },
        uWaterSSS: { value: new Color(0.08, 0.28, 0.38) },
        uPortalPos: { value: new Vector3(0, 0, -290) },
        uPortalOpen: { value: 0 },
        uPortalCol: { value: new Color(1.45, 0.72, 0.16) },
        uClipBelow: { value: 0.0 },
        ...skyBehindU,
        uSnow: { value: 1.0 },
        uRangeOffset: { value: 0.0 },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aBerg; // x, z, scaleXZ, scaleY
        attribute vec3 aSeed; // rotY, seed, stretchZ
        uniform float uTravelZ;
        uniform float uSeaLevel;
        uniform float uRangeOffset;
        varying vec3 vNormal;
        varying vec3 vWorldPos;
        varying vec3 vObjPos;
        varying float vDist;
        varying float vSeed;
        varying float vEdge;
        varying float vZ;
        void main() {
          float z = mod(aBerg.y + uTravelZ + 560.0, 600.0) - 560.0;
          // Skip mountains entirely behind the camera
          if (z - aBerg.z * 1.3 > cameraPosition.z) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
          float c = cos(aSeed.x), s = sin(aSeed.x);
          // Full constant mountain height — fade smoothly from horizon mist instead of rising!
          float mirror = fract(aSeed.y * 0.37) < 0.5 ? -1.0 : 1.0;
          float hVar = 0.75 + 0.5 * fract(aSeed.y * 0.713);
          vec3 lp = vec3(position.x * aBerg.z * mirror, position.y * aBerg.w * hVar, position.z * aBerg.z * aSeed.z);
          vec3 rp = vec3(lp.x * c - lp.z * s, lp.y, lp.x * s + lp.z * c);
          // Seated solidly at seaLevel so outer coastal slopes descend naturally underwater
          vec3 wp = vec3(aBerg.x + sign(aBerg.x) * uRangeOffset, uSeaLevel + 0.4, z) + rp;
          vec3 sn = normalize(vec3(normal.x * mirror / max(aBerg.z, 0.1), normal.y / max(aBerg.w * hVar, 0.1), normal.z / max(aBerg.z * aSeed.z, 0.1)));
          vec3 rn = normalize(vec3(sn.x * c - sn.z * s, sn.y, sn.x * s + sn.z * c));
          vNormal = rn;
          vWorldPos = wp;
          vObjPos = lp;
          vDist = length(wp.xz - cameraPosition.xz);
          vSeed = aSeed.y;
          vZ = z;
          // Smoothly reaches 0 well inside the PlaneGeometry perimeter so no square underwater border can ever show
          vEdge = smoothstep(0.95, 0.56, max(abs(position.x), abs(position.z)));
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uSeaLevel;
        uniform vec3 uSunDir;
        uniform vec3 uSunCol;
        uniform vec3 uSkyHorizon;
        uniform vec3 uSkyZenith;
        uniform vec3 uWaterDeep;
        uniform vec3 uWaterSSS;
        uniform vec3 uPortalPos;
        uniform float uPortalOpen;
        uniform vec3 uPortalCol;
        uniform float uClipBelow;
        uniform float uSnow;
        varying vec3 vNormal;
        varying vec3 vWorldPos;
        varying vec3 vObjPos;
        varying float vDist;
        varying float vSeed;
        varying float vEdge;
        varying float vZ;
        ${NOISE_GLSL}
        ${WATER_HAZE_GLSL}
        ${SKY_BEHIND_GLSL}

        float rockErosion(vec3 p) {
          float f1 = 1.0 - abs(fbm3(p * 0.95) * 2.0 - 1.0);
          float f2 = fbm3(p * 2.6 + vec3(f1 * 1.1));
          float strata = sin(p.y * 4.5 + f1 * 3.2) * 0.5 + 0.5;
          return f1 * 0.45 + f2 * 0.40 + strata * 0.15;
        }

        void main() {
          if (uClipBelow > 0.5 && vWorldPos.y < uSeaLevel - 0.35) discard;
          float farAlpha = smoothstep(-558.0, -440.0, vZ);
          if (farAlpha < 0.005) discard;
          float farHaze = smoothstep(-460.0, -340.0, vZ);
          float aboveWater = vWorldPos.y - uSeaLevel;

          // Object-locked 3D normal-mapped basalt strata & wind-carved snowdrifts (zero swimming!)
          vec3 baseN = normalize(vNormal);
          vec3 rp = vObjPos * 0.095 + vec3(vSeed * 0.31);
          float h0 = rockErosion(rp);
          float eps = 0.07;
          vec3 g = vec3(
            rockErosion(rp + vec3(eps, 0.0, 0.0)) - h0,
            rockErosion(rp + vec3(0.0, eps, 0.0)) - h0,
            rockErosion(rp + vec3(0.0, 0.0, eps)) - h0
          ) / eps;
          vec3 N = normalize(baseN - (g - baseN * dot(g, baseN)) * 0.38);

          vec3 V = normalize(cameraPosition - vWorldPos);
          float ndl = max(dot(N, uSunDir), 0.0);

          // Natural Nordic/Arctic fjord palette: dark weathered basalt/slate cliffs + crisp snowfields on flatter slopes & upper ridges
          vec3 darkBasalt = mix(vec3(0.065, 0.075, 0.090), vec3(0.16, 0.175, 0.195), smoothstep(0.22, 0.78, h0));
          vec3 snowAlbedo = mix(vec3(0.76, 0.84, 0.92), vec3(0.95, 0.97, 1.0), smoothstep(0.32, 0.85, h0));
          // Snow clings naturally to slopes with upward N.y and higher elevation, leaving dark steep cliff faces exposed
          float snowSlope = smoothstep(0.46, 0.76, N.y + (h0 - 0.5) * 0.28 + smoothstep(6.0, 26.0, aboveWater) * 0.16);
          float snowLine = smoothstep(1.2, 4.8, aboveWater);
          float snowMask = snowSlope * snowLine * uSnow;
          vec3 albedo = mix(darkBasalt, snowAlbedo, snowMask);

          // Subtle pale glacial-blue tint only in shadowed snow troughs
          vec3 amb = mix(uSkyHorizon * 0.45, uSkyZenith * 0.75 + vec3(0.06, 0.12, 0.18), clamp(N.y * 0.5 + 0.5, 0.0, 1.0));
          vec3 H = normalize(V + uSunDir);
          float spec = pow(max(dot(N, H), 0.0), mix(24.0, 48.0, snowMask)) * mix(0.18, 0.35, snowMask);
          vec3 col = albedo * (amb + uSunCol * 0.75 * ndl) + uSunCol * spec * 0.45;
          if (uPortalOpen > 0.01) {
            vec3 toP = uPortalPos - vWorldPos;
            float pDist = length(toP);
            float pLit = max(dot(N, toP / max(pDist, 0.001)), 0.0);
            float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0010);
            col += albedo * uPortalCol * 2.6 * pLit * pAtten * uPortalOpen;
          }

          // Wet dark coastal rock zone + soft organic surf foam straddling the waterline smoothly
          float wet = 1.0 - smoothstep(-0.8, 2.8, aboveWater);
          col *= mix(1.0, 0.56, wet);
          float fn = fbm2(vObjPos.xz * 0.32 + vec2(uTime * 0.20, -uTime * 0.16));
          float surfD = (aboveWater - 0.15) / (0.55 + fn * 0.85);
          float surf = exp(-surfD * surfD) * smoothstep(0.26, 0.72, fn);
          // Surf lit by the scene's sky and sun, not a fixed white
          vec3 surfCol = uSkyHorizon * 0.55 + uSunCol * 0.12 * (0.3 + 0.7 * ndl);
          col = mix(col, surfCol, clamp(surf * 0.4, 0.0, 0.4));

          // Continuous underwater fade below sea level -> mathematically reaches uWaterDeep before mesh perimeter (zero border!)
          float depth = max(-aboveWater, 0.0);
          float subMask = smoothstep(0.45, -0.55, aboveWater);
          float atten = exp(-depth * 0.32) * vEdge;
          vec3 subCol = mix(uWaterDeep, (col * 0.55 + uWaterSSS * 0.35), atten);
          // Horizon aerial fog applies only above water; underwater shelf stays merged in abyssal uWaterDeep
          float fog = max(smoothstep(175.0, 530.0, vDist), 1.0 - farHaze) * (1.0 - subMask);
          vec3 rdH = normalize(vWorldPos - cameraPosition);
          col = mix(col, skyBehind(rdH, waterHaze(rdH, uSunDir, uSunCol, uSkyHorizon, uSkyZenith)), fog);
          col = mix(col, subCol, subMask);
          gl_FragColor = vec4(col, farAlpha);
        }
      `,
    });

    // Near mountains (the first 4 of each shape) pass close to the camera and get a denser grid
    const perArch = 9;
    const nearCount = 4;
    for (let a = 0; a < 3; a++) {
      const aBerg = new Float32Array(perArch * 4);
      const aSeed = new Float32Array(perArch * 3);
      for (let i = 0; i < perArch; i++) {
        const gIdx = a * perArch + i;
        const side = (gIdx % 2 === 0 ? -1 : 1);
        const isNear = i < nearCount;
        const sxz = isNear ? (42.0 + Math.random() * 28.0) : (58.0 + Math.random() * 48.0);
        const sy = sxz * (0.36 + Math.random() * 0.24);
        const x = side * (sxz * 0.85 + (isNear ? (18 + Math.random() * 24) : (52 + Math.random() * 95)));
        const z = -560 + (gIdx / (perArch * 3)) * 600 + (Math.random() - 0.5) * 32;
        aBerg[i * 4] = x; aBerg[i * 4 + 1] = z; aBerg[i * 4 + 2] = sxz; aBerg[i * 4 + 3] = sy;
        aSeed[i * 3] = Math.random() * Math.PI * 2;
        aSeed[i * 3 + 1] = Math.random() * 100.0;
        aSeed[i * 3 + 2] = 0.72 + Math.random() * 0.58;
      }
      dummy.position.set(0, 0, 0); dummy.updateMatrix();
      for (const [from, to, segs] of [[0, nearCount, 72], [nearCount, perArch, 32]]) {
        const geo = buildMountainGeometry(a, segs);
        geo.setAttribute("aBerg", new InstancedBufferAttribute(aBerg.slice(from * 4, to * 4), 4));
        geo.setAttribute("aSeed", new InstancedBufferAttribute(aSeed.slice(from * 3, to * 3), 3));
        const mesh = new InstancedMesh(geo, mat, to - from);
        mesh.frustumCulled = false;
        mesh.renderOrder = 1;
        for (let i = 0; i < to - from; i++) mesh.setMatrixAt(i, dummy.matrix);
        group.add(mesh);
      }
    }

    return {
      mesh: group,
      setClipBelow(flag) {
        mat.uniforms.uClipBelow.value = flag ? 1.0 : 0.0;
      },
      applyMood(sunDir, sunCol, skyHorizon, skyZenith, seaLevel, waterDeep, waterSSS, snow = 1, rangeOffset = 0) {
        mat.uniforms.uSnow.value = snow;
        mat.uniforms.uRangeOffset.value = rangeOffset;
        mat.uniforms.uSunDir.value.copy(sunDir);
        mat.uniforms.uSunCol.value.copy(sunCol);
        mat.uniforms.uSkyHorizon.value.copy(skyHorizon);
        mat.uniforms.uSkyZenith.value.copy(skyZenith);
        mat.uniforms.uSeaLevel.value = seaLevel;
        mat.uniforms.uWaterDeep.value.copy(waterDeep);
        mat.uniforms.uWaterSSS.value.copy(waterSSS);
      },
      update(ctx) {
        mat.uniforms.uTime.value = ctx.time;
        mat.uniforms.uTravelZ.value = ctx.travelZ;
        if (mat.uniforms.uPortalPos) {
          mat.uniforms.uPortalPos.value.copy(ctx.portalPos);
          mat.uniforms.uPortalOpen.value = ctx.portalOpen;
          if (ctx.portalColor && mat.uniforms.uPortalCol) mat.uniforms.uPortalCol.value.copy(ctx.portalColor);
        }
      },
    };
  }

  // 6. Delicate 3D submerged moon jellyfish (ghostly saucer-dome bells, 4-leaf inner core, gossamer trailing filaments)
  function createJellyfish() {
    const group = new Object3D();
    const dummy = new Object3D();

    const positions = [];
    const normals = [];
    const parts = []; // x = partType (0=bell, 1=tentacle), y = radial/length param (0..1), z = angle/ribbonId

    // 1. Delicate shallow moon-jelly saucer bell (22 radial x 10 latitude segments)
    const radSegs = 22, latSegs = 10;
    const bellPts = [];
    for (let j = 0; j <= latSegs; j++) {
      const v = j / latSegs; // 0 (apex) .. 1 (margin)
      const phi = v * Math.PI * 0.58;
      // Graceful flattened saucer profile with a subtle inward lip at the very margin
      const rBase = Math.sin(phi) * (1.0 - 0.08 * Math.pow(v, 4.0));
      const yBase = Math.cos(phi) * 0.44;
      const row = [];
      for (let i = 0; i <= radSegs; i++) {
        const u = (i / radSegs) * Math.PI * 2;
        const scallop = 1.0 + 0.025 * Math.cos(u * 8.0) * v * v;
        const x = Math.cos(u) * rBase * scallop;
        const z = Math.sin(u) * rBase * scallop;
        const y = yBase + 0.02 * Math.cos(u * 8.0) * v * v;
        row.push({ x, y, z, v, u });
      }
      bellPts.push(row);
    }
    for (let j = 0; j < latSegs; j++) {
      for (let i = 0; i < radSegs; i++) {
        const a = bellPts[j][i], b = bellPts[j + 1][i], c = bellPts[j + 1][i + 1], d = bellPts[j][i + 1];
        const pushV = (p) => {
          positions.push(p.x, p.y, p.z);
          const len = Math.hypot(p.x, p.y * 2.0, p.z) || 1;
          normals.push(p.x / len, (p.y * 2.0) / len, p.z / len);
          parts.push(0.0, p.v, p.u);
        };
        pushV(a); pushV(b); pushV(c);
        pushV(a); pushV(c); pushV(d);
      }
    }

    // 2. 14 whisper-thin gossamer trailing filaments & delicate inner oral arms
    const tentCount = 14, tentSegs = 14;
    for (let t = 0; t < tentCount; t++) {
      const isOral = t < 4;
      const ang = isOral ? (t / 4) * Math.PI * 2 + 0.4 : ((t - 4) / 10) * Math.PI * 2;
      const r0 = isOral ? 0.16 : 0.78;
      const cx = Math.cos(ang) * r0, cz = Math.sin(ang) * r0;
      const tx = -Math.sin(ang), tz = Math.cos(ang);
      const tLen = isOral ? (1.2 + (t % 2) * 0.35) : (1.6 + (t % 3) * 0.55);
      for (let s = 0; s < tentSegs; s++) {
        const f0 = s / tentSegs, f1 = (s + 1) / tentSegs;
        const baseW = isOral ? 0.036 : 0.016;
        const w0 = baseW * (1.0 - f0 * 0.82), w1 = baseW * (1.0 - f1 * 0.82);
        const y0 = 0.04 - f0 * tLen, y1 = 0.04 - f1 * tLen;
        const p00 = [cx - tx * w0, y0, cz - tz * w0], p01 = [cx + tx * w0, y0, cz + tz * w0];
        const p10 = [cx - tx * w1, y1, cz - tz * w1], p11 = [cx + tx * w1, y1, cz + tz * w1];
        const nx = Math.cos(ang), nz = Math.sin(ang);
        const addTri = (pa, pb, pc, fa, fb, fc) => {
          positions.push(...pa, ...pb, ...pc);
          normals.push(nx, 0, nz, nx, 0, nz, nx, 0, nz);
          parts.push(1.0, fa, t, 1.0, fb, t, 1.0, fc, t);
        };
        addTri(p00, p10, p11, f0, f1, f1);
        addTri(p00, p11, p01, f0, f1, f0);
      }
    }

    // Build clean BufferGeometry via PlaneGeometry's BufferAttribute constructor
    const cleanGeo = new PlaneGeometry(1, 1);
    cleanGeo.setIndex(null);
    cleanGeo.deleteAttribute("uv");
    const BufferAttributeCtor = cleanGeo.attributes.position.constructor;
    cleanGeo.setAttribute("position", new BufferAttributeCtor(new Float32Array(positions), 3));
    cleanGeo.setAttribute("normal", new BufferAttributeCtor(new Float32Array(normals), 3));
    cleanGeo.setAttribute("aPart", new BufferAttributeCtor(new Float32Array(parts), 3));

    const count = 30;
    const mesh = new InstancedMesh(cleanGeo, null, count);
    mesh.frustumCulled = false;
    mesh.renderOrder = 1; // renders beneath semi-translucent ocean surface!

    const aJelly = new Float32Array(count * 4); // x, depthBelowSea, z, scale
    const aJMeta = new Float32Array(count * 3); // phase, huePick, tilt
    for (let i = 0; i < count; i++) {
      const side = (i % 2 === 0 ? -1 : 1);
      const x = side * (4.5 + Math.random() * 28.0) + (Math.random() - 0.5) * 6.0;
      const depthBelow = 2.6 + Math.random() * 7.2;
      const z = -150 + (i / count) * 175 + (Math.random() - 0.5) * 14;
      const sc = 0.48 + Math.random() * 0.62;
      aJelly[i * 4] = x; aJelly[i * 4 + 1] = depthBelow; aJelly[i * 4 + 2] = z; aJelly[i * 4 + 3] = sc;
      aJMeta[i * 3] = Math.random() * Math.PI * 2;
      aJMeta[i * 3 + 1] = Math.random();
      aJMeta[i * 3 + 2] = (Math.random() - 0.5) * 0.55;
      dummy.position.set(0, 0, 0); dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    }
    cleanGeo.setAttribute("aJelly", new InstancedBufferAttribute(aJelly, 4));
    cleanGeo.setAttribute("aJMeta", new InstancedBufferAttribute(aJMeta, 3));

    const mat = new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      blending: NormalBlending,
      uniforms: {
        uTime: { value: 0 },
        uTravelZ: { value: 0 },
        uSeaLevel: { value: -5.6 },
        uJellyAmt: { value: 0.0 },
        uBiolum: { value: 0.0 },
      },
      vertexShader: /* glsl */ `
        attribute vec3 aPart;
        attribute vec4 aJelly;
        attribute vec3 aJMeta;
        uniform float uTime;
        uniform float uTravelZ;
        uniform float uSeaLevel;
        varying vec3 vNormal;
        varying vec3 vWorldPos;
        varying vec3 vPart;
        varying vec3 vMeta;
        varying float vDepth;
        varying float vFade;

        void main() {
          float z = mod(aJelly.z + uTravelZ + 150.0, 175.0) - 150.0;
          float appear = smoothstep(-150.0, -105.0, z) * (1.0 - smoothstep(-8.0, 6.0, z));
          float ph = uTime * 1.85 + aJMeta.x;
          float pulse = sin(ph);
          vec3 p = position;

          if (aPart.x < 0.5) {
            // Smooth rhythmic moon-jelly contraction
            float flare = 1.0 + 0.16 * pulse * pow(aPart.y, 1.3);
            p.xz *= flare;
            p.y *= (1.0 - 0.12 * pulse * aPart.y);
          } else {
            // Whisper-thin filaments trailing organically in curved currents
            float curl = sin(ph - aPart.y * 5.2 + aPart.z * 1.3) * 0.28 * aPart.y;
            float curlZ = cos(ph * 0.85 - aPart.y * 4.4 + aPart.z * 2.1) * 0.24 * aPart.y;
            p.x += curl;
            p.z += curlZ + aPart.y * aPart.y * 0.35;
          }

          float tilt = aJMeta.z + sin(ph * 0.45) * 0.12;
          float ct = cos(tilt), st = sin(tilt);
          p = vec3(p.x * ct - p.y * st, p.x * st + p.y * ct, p.z) * aJelly.w;
          vec3 n = normalize(vec3(normal.x * ct - normal.y * st, normal.x * st + normal.y * ct, normal.z));

          float bob = sin(ph) * 0.28;
          float wy = uSeaLevel - aJelly.y + bob;
          vec3 wp = vec3(aJelly.x, wy, z) + p;
          vNormal = n;
          vWorldPos = wp;
          vPart = aPart;
          vMeta = aJMeta;
          vDepth = max(uSeaLevel - wp.y, 0.0);
          vFade = appear;
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uJellyAmt;
        uniform float uBiolum;
        varying vec3 vNormal;
        varying vec3 vWorldPos;
        varying vec3 vPart;
        varying vec3 vMeta;
        varying float vDepth;
        varying float vFade;

        void main() {
          if (vFade < 0.01 || uJellyAmt < 0.01) discard;
          vec3 N = normalize(vNormal);
          vec3 V = normalize(cameraPosition - vWorldPos);
          float fres = pow(1.0 - abs(dot(N, V)), 2.8);

          // Daytime: subtle non-glowing milky opalescent moon-jelly; Night (uBiolum > 0): soft deep-sea cyan/violet glow
          vec3 dayCol = mix(vec3(0.32, 0.44, 0.50), vec3(0.42, 0.44, 0.48), vMeta.y);
          vec3 nightCol = mix(vec3(0.16, 0.85, 1.15), vec3(0.55, 0.42, 1.05), smoothstep(0.45, 0.92, vMeta.y));
          vec3 baseCol = mix(dayCol, nightCol * 1.15, uBiolum);

          float lum = 0.0;
          if (vPart.x < 0.5) {
            // Translucent ghostly rim + subtle 4-leaf moon-jelly clover organ inside the apex
            float clover = pow(max(cos(vPart.z * 2.0), 0.0), 4.0) * exp(-pow((vPart.y - 0.36) / 0.14, 2.0)) * 0.55;
            float margin = smoothstep(0.76, 1.0, vPart.y) * 0.40;
            lum = fres * 0.78 + clover + margin;
          } else {
            // Very faint gossamer trailing filaments
            lum = pow(max(1.0 - vPart.y, 0.0), 1.4) * 0.44;
          }

          float atten = exp(-vDepth * 0.25);
          float alpha = clamp(lum * atten * vFade * uJellyAmt * mix(0.28, 0.58, uBiolum), 0.0, 0.72);
          if (alpha < 0.005) discard;
          // Only self-emissive glow at night; purely shaded translucent tissue in daylight
          vec3 col = baseCol * mix(0.65, 1.35, uBiolum);
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });
    mesh.material = mat;
    group.add(mesh);

    return {
      mesh: group,
      applyMood(seaLevel, jellyAmt, biolum) {
        mat.uniforms.uSeaLevel.value = seaLevel;
        mat.uniforms.uJellyAmt.value = jellyAmt;
        mat.uniforms.uBiolum.value = biolum;
      },
      update(ctx) {
        mat.uniforms.uTime.value = ctx.time;
        mat.uniforms.uTravelZ.value = ctx.travelZ;
        if (mat.uniforms.uPortalPos) {
          mat.uniforms.uPortalPos.value.copy(ctx.portalPos);
          mat.uniforms.uPortalOpen.value = ctx.portalOpen;
          if (ctx.portalColor && mat.uniforms.uPortalCol) mat.uniforms.uPortalCol.value.copy(ctx.portalColor);
        }
      },
    };
  }

  // 7. Soft volumetric cloudy sea-fog banks skimming over the waves (zero box-clipping cuts!)
  function createWaterFog() {
    const count = 110;
    const geo = new PlaneGeometry(1, 1);
    const mesh = new InstancedMesh(geo, null, count);
    mesh.frustumCulled = false;
    mesh.renderOrder = 3;

    const dummy = new Object3D();
    const aPuff = new Float32Array(count * 4); // x, heightAboveSea, z, size
    const aMeta = new Float32Array(count * 3); // aspect, seed, rot
    for (let i = 0; i < count; i++) {
      // Cluster puffs into 8 distinct dense fog banks separated by wide clearings
      const bankIdx = i % 8;
      const bSide = bankIdx % 3 === 0 ? 0 : (bankIdx % 2 === 0 ? -1 : 1);
      const bx = bSide === 0 ? ((bankIdx * 37.3) % 42 - 21) : bSide * (26 + ((bankIdx * 31.7) % 82));
      const bz = -460 + (bankIdx / 8) * 480 + ((bankIdx % 2 === 0) ? -18 : 24);
      const x = bx + (Math.random() - 0.5) * 34.0;
      const z = bz + (Math.random() - 0.5) * 28.0;
      const hAbove = 2.4 + Math.random() * 8.0;
      const sz = 24.0 + Math.random() * 38.0;
      aPuff[i * 4] = x; aPuff[i * 4 + 1] = hAbove; aPuff[i * 4 + 2] = z; aPuff[i * 4 + 3] = sz;
      aMeta[i * 3] = 1.65 + Math.random() * 0.95; // wide horizontal cloud-bank aspect
      aMeta[i * 3 + 1] = Math.random() * 100.0;
      aMeta[i * 3 + 2] = (Math.random() - 0.5) * 0.25;
      dummy.position.set(0, 0, 0); dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    }
    geo.setAttribute("aPuff", new InstancedBufferAttribute(aPuff, 4));
    geo.setAttribute("aMeta", new InstancedBufferAttribute(aMeta, 3));

    const mat = new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      uniforms: {
        uTime: { value: 0 },
        uTravelZ: { value: 0 },
        uSeaLevel: { value: -5.6 },
        uFogAmt: { value: 0.65 },
        uSunDir: { value: new Vector3(0.36, 0.14, -0.92).normalize() },
        uSunCol: { value: new Color(2.4, 1.42, 0.70) },
        uSkyHorizon: { value: new Color(0.68, 0.44, 0.28) },
        uCloudDark: { value: new Color(0.14, 0.19, 0.32) },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aPuff;
        attribute vec3 aMeta;
        uniform float uTime;
        uniform float uTravelZ;
        uniform float uSeaLevel;
        varying vec2 vUv;
        varying vec3 vWorldPos;
        varying float vSeed;
        varying float vFade;
        void main() {
          vUv = uv;
          vSeed = aMeta.y;
          float z = mod(aPuff.z + uTravelZ + 470.0, 510.0) - 470.0;
          float bx = aPuff.x + sin(uTime * 0.09 + aMeta.y) * 10.0;
          vec3 center = vec3(bx, uSeaLevel + aPuff.y, z);

          float dist = length(center - cameraPosition);
          float farFade = smoothstep(-470.0, -340.0, z);
          float nearFade = smoothstep(14.0, 48.0, dist);
          vFade = farFade * nearFade;

          float c = cos(aMeta.z), s = sin(aMeta.z);
          vec2 rp = mat2(c, -s, s, c) * vec2(position.x * aPuff.w * aMeta.x, position.y * aPuff.w * 0.56);
          vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
          vec3 camUp = vec3(0.0, 1.0, 0.0); // keep mist banks upright & horizontal over the sea
          vec3 wp = center + camRight * rp.x + camUp * rp.y;
          vWorldPos = wp;
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uTravelZ;
        uniform float uSeaLevel;
        uniform float uFogAmt;
        uniform vec3 uSunDir;
        uniform vec3 uSunCol;
        uniform vec3 uSkyHorizon;
        uniform vec3 uCloudDark;
        varying vec2 vUv;
        varying vec3 vWorldPos;
        varying float vSeed;
        varying float vFade;
        ${NOISE_GLSL}
        void main() {
          if (vFade < 0.005 || uFogAmt < 0.01) discard;
          // Soft height fade right above the ocean so mist never produces a hard intersection line on waves!
          float aboveSea = vWorldPos.y - uSeaLevel;
          float seaFade = smoothstep(0.4, 4.2, aboveSea);
          if (seaFade < 0.005) discard;

          vec2 p = vUv * 2.0 - 1.0;
          float r2 = dot(p, p);
          if (r2 > 1.0) discard;

          // Large-scale ocean-space patchiness: distinct open clearings alternating with denser fog banks
          vec2 patchUv = vec2(vWorldPos.x, vWorldPos.z - uTravelZ) * 0.0046;
          float patchDensity = smoothstep(0.32, 0.72, fbm2(patchUv + vec2(3.1, -1.7)));
          if (patchDensity < 0.01) discard;

          // Swirling, domain-warped billowing cumulus-mist density
          vec2 np = p * vec2(1.9, 1.5) + vec2(vSeed * 0.37 + uTime * 0.045, vSeed * 0.19 - uTime * 0.02);
          float n1 = fbm2(np);
          float n2 = fbm2(np * 2.3 + vec2(n1 * 1.45, -n1 * 1.1));
          float radial = smoothstep(1.0, 0.14, r2);
          float cloud = smoothstep(0.28, 0.84, n1 * 0.55 + n2 * 0.45) * radial;
          float alpha = clamp(cloud * seaFade * vFade * uFogAmt * patchDensity * 0.58, 0.0, 0.64);
          if (alpha < 0.004) discard;

          // Volumetric cloud-puff lighting: bright sunlit upper dome + silver forward scatter vs cool shadowed belly
          vec3 rd = normalize(vWorldPos - cameraPosition);
          float sunFwd = pow(max(dot(rd, uSunDir), 0.0), 4.0);
          float topShade = clamp(vUv.y * 0.82 + (n2 - 0.35) * 0.55, 0.0, 1.0);
          vec3 litTop = mix(uSkyHorizon * 0.94 + vec3(0.14), uSunCol * 0.62 + uSkyHorizon * 0.55, 0.35 + 0.55 * sunFwd);
          vec3 shadBot = mix(uCloudDark * 1.15, uSkyHorizon * 0.58, 0.48);
          vec3 col = mix(shadBot, litTop, topShade);

          gl_FragColor = vec4(col, alpha);
        }
      `,
    });
    mesh.material = mat;
    return {
      mesh,
      applyMood(sunDir, sunCol, skyHorizon, cloudDark, seaLevel, fogAmt) {
        mat.uniforms.uSunDir.value.copy(sunDir);
        mat.uniforms.uSunCol.value.copy(sunCol);
        mat.uniforms.uSkyHorizon.value.copy(skyHorizon);
        mat.uniforms.uCloudDark.value.copy(cloudDark);
        mat.uniforms.uSeaLevel.value = seaLevel;
        mat.uniforms.uFogAmt.value = fogAmt;
      },
      update(ctx) {
        mat.uniforms.uTime.value = ctx.time;
        mat.uniforms.uTravelZ.value = ctx.travelZ;
        if (mat.uniforms.uPortalPos) {
          mat.uniforms.uPortalPos.value.copy(ctx.portalPos);
          mat.uniforms.uPortalOpen.value = ctx.portalOpen;
          if (ctx.portalColor && mat.uniforms.uPortalCol) mat.uniforms.uPortalCol.value.copy(ctx.portalColor);
        }
      },
    };
  }

  const oceanRuins = createOceanRuins();
  scene.add(oceanRuins.mesh);
  const waterspout = createWaterspout();
  waterspout.mesh.renderOrder = 3;
  scene.add(waterspout.mesh);
  const icebergs = createIcebergs();
  scene.add(icebergs.mesh);
  const jellyfish = createJellyfish();
  scene.add(jellyfish.mesh);
  const waterFog = createWaterFog();
  scene.add(waterFog.mesh);

  // Subtle sparse sea-spray / mist streaks skimming above the waves
  const spray = createStreakField({
    count: 140,
    rMin: 3.0,
    rMax: 28,
    yOffset: -2.4,
    yScale: 0.22,
    baseLength: 2.2,
    baseWidth: 0.075,
    goldRatio: 0.65,
    speedScale: 1.2,
  });
  spray.mesh.renderOrder = 3;
  scene.add(spray.mesh);

  // Quarter-res planar reflection target for real wave-rippled reflections of pylons, mountains, waterspout & portal
  const rtRefl = new WebGLRenderTarget(320, 200, {
    type: HalfFloatType,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: true,
    stencilBuffer: false,
    samples: 4,
  });
  const rtNextRefl = new WebGLRenderTarget(320, 200, {
    type: HalfFloatType,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: true,
    stencilBuffer: false,
  });
  oceanMat.uniforms.uReflMap.value = rtRefl.texture;
  const reflCamera = new PerspectiveCamera(62, 16 / 9, 0.25, 1600);
  const reflFwd = new Vector3();
  const reflUp = new Vector3();
  const reflTarget = new Vector3();
  const reflProj = new Vector3();
  const prevClearCol = new Color();


  return {
    name: "water",
    label: "Water",
    scene,
    applyVariation({ palette, dist, seed }) {
      const rnd = seed != null;
      const sunDir = dist.sunDir ? new Vector3(...dist.sunDir).normalize() : new Vector3(0.36, 0.14, -0.92).normalize();
      if (rnd) {
        if (Math.random() < 0.5) sunDir.x = -sunDir.x;
        sunDir.x += (Math.random() - 0.5) * 0.28;
        sunDir.y = Math.max(0.06, Math.min(0.45, sunDir.y + (Math.random() - 0.5) * 0.10));
        sunDir.normalize();
      }
      const sunCol = dist.sunCol ? new Color(...dist.sunCol) : palette.accent.clone().multiplyScalar(1.3);
      const skyZenith = dist.skyZenith ? new Color(...dist.skyZenith) : palette.bg.clone();
      const skyHorizon = dist.skyHorizon ? new Color(...dist.skyHorizon) : palette.primary.clone();
      const cloudDark = dist.cloudDark ? new Color(...dist.cloudDark) : palette.bg.clone().multiplyScalar(1.4);
      const waterDeep = dist.waterDeep ? new Color(...dist.waterDeep) : palette.waterDeep.clone();
      const waterSSS = dist.waterSSS ? new Color(...dist.waterSSS) : palette.waterSSS.clone();
      const seaLevel = (dist.seaLevel ?? -5.6) + (rnd ? (Math.random() - 0.5) * 1.4 : 0.0);
      const cloudCover = Math.max(0.12, Math.min(0.92, (dist.cloudCover ?? 0.56) + (rnd ? (Math.random() - 0.5) * 0.30 : 0.0)));
      const cloudScale = (dist.cloudScale ?? 1.0) * (rnd ? 0.78 + Math.random() * 0.45 : 1.0);

      skyMat.uniforms.uAccent.value.copy(palette.accent);
      skyMat.uniforms.uSunDir.value.copy(sunDir);
      skyMat.uniforms.uSunCol.value.copy(sunCol);
      skyMat.uniforms.uSkyZenith.value.copy(skyZenith);
      skyMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      skyMat.uniforms.uCloudCover.value = cloudCover;
      skyMat.uniforms.uCloudDensity.value = dist.cloudDensity ?? 1.08;
      skyMat.uniforms.uCloudScale.value = cloudScale;
      skyMat.uniforms.uCloudTop.value = dist.cloudTop ?? 1.05;
      skyMat.uniforms.uCloudDark.value.copy(cloudDark);
      skyMat.uniforms.uCirrus.value = dist.cirrus ?? 0.45;
      skyMat.uniforms.uLightning.value = dist.lightning ?? 0.0;
      skyMat.uniforms.uStarVis.value = dist.starVis ?? 0.0;
      skyMat.uniforms.uWaterDeep.value.copy(waterDeep);

      oceanMat.uniforms.uAccent.value.copy(palette.accent);
      oceanMat.uniforms.uAccentHot.value.copy(palette.accentHot);
      oceanMat.uniforms.uSecondary.value.copy(palette.secondary);
      oceanMat.uniforms.uSunDir.value.copy(sunDir);
      oceanMat.uniforms.uSunCol.value.copy(sunCol);
      oceanMat.uniforms.uSkyZenith.value.copy(skyZenith);
      oceanMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      oceanMat.uniforms.uCloudCover.value = cloudCover;
      oceanMat.uniforms.uCloudDensity.value = dist.cloudDensity ?? 1.08;
      oceanMat.uniforms.uCloudScale.value = cloudScale;
      oceanMat.uniforms.uCloudTop.value = dist.cloudTop ?? 1.05;
      oceanMat.uniforms.uCloudDark.value.copy(cloudDark);
      oceanMat.uniforms.uCirrus.value = dist.cirrus ?? 0.45;
      oceanMat.uniforms.uLightning.value = dist.lightning ?? 0.0;
      oceanMat.uniforms.uStarVis.value = dist.starVis ?? 0.0;

      oceanMat.uniforms.uWaterDeep.value.copy(waterDeep);
      oceanMat.uniforms.uWaterSSS.value.copy(waterSSS);
      oceanMat.uniforms.uWaveHeight.value = (dist.waveHeight ?? 1.18) * (rnd ? 0.72 + Math.random() * 0.56 : 1.0);
      oceanMat.uniforms.uWaveChop.value = (dist.waveChop ?? 1.02) * (rnd ? 0.75 + Math.random() * 0.52 : 1.0);
      oceanMat.uniforms.uWaveFreq.value = (dist.waveFreq ?? 0.92) * (rnd ? 0.78 + Math.random() * 0.46 : 1.0);
      oceanMat.uniforms.uCrossSea.value = (dist.crossSea ?? 0.25) * (rnd ? 0.5 + Math.random() * 1.1 : 1.0);
      const baseMicro = dist.microChop ?? 0.85;
      oceanMat.uniforms.uMicroChop.value = rnd ? Math.max(0.08, Math.min(1.65, baseMicro * (0.45 + Math.random() * 1.15))) : baseMicro;
      oceanMat.uniforms.uFoamLevel.value = Math.max(0.05, Math.min(1.0, (dist.foamLevel ?? 0.55) * (rnd ? 0.65 + Math.random() * 0.70 : 1.0)));
      oceanMat.uniforms.uSeaLevel.value = seaLevel;
      oceanMat.uniforms.uWindAngle.value = rnd ? Math.random() * Math.PI * 2 : (dist.windAngle ?? 0.35);
      oceanMat.uniforms.uBiolum.value = dist.biolum ?? 0.0;
      oceanMat.uniforms.uSlickStrength.value = dist.slickStrength ?? 0.38;
      oceanMat.uniforms.uFishAmt.value = dist.fish ?? 1.0;
      oceanMat.uniforms.uJellyAmt.value = dist.jellyfish ?? 0.0;

      oceanRuins.mesh.visible = dist.ruins === true;
      oceanMat.uniforms.uPylonVis.value = dist.ruins === true ? 1.0 : 0.0;
      oceanRuins.applyMood(
        sunDir, sunCol, skyHorizon, skyZenith, palette.accent, seaLevel, waterDeep,
        (dist.pylonTilt ?? 0.18) * (rnd ? 0.65 + Math.random() * 0.75 : 1.0),
        (dist.pylonScatter ?? 0.65) * (rnd ? 0.65 + Math.random() * 0.75 : 1.0)
      );

      waterspout.mesh.visible = dist.waterspout === true;
      waterspout.applyMood(sunDir, sunCol, skyHorizon, skyZenith, cloudDark, seaLevel);

      icebergs.mesh.visible = dist.icebergs === true;
      icebergs.applyMood(sunDir, sunCol, skyHorizon, skyZenith, seaLevel, waterDeep, waterSSS, dist.mountainSnow ?? 1.0, dist.mountainOffset ?? 0.0);

      const jellyAmt = dist.jellyfish ?? 0.0;
      jellyfish.mesh.visible = jellyAmt > 0.01;
      jellyfish.applyMood(seaLevel, jellyAmt, dist.biolum ?? 0.0);

      const fogAmt = Math.max(0.0, Math.min(1.2, (dist.fogAmt ?? 0.55) * (rnd ? 0.55 + Math.random() * 0.85 : 1.0)));
      waterFog.mesh.visible = fogAmt > 0.01;
      waterFog.applyMood(sunDir, sunCol, skyHorizon, cloudDark, seaLevel, fogAmt);

      spray.mesh.visible = (dist.foamLevel ?? 0.55) > 0.25;
      spray.material.uniforms.uWarmColor.value.copy(sunCol).multiplyScalar(0.55);
      spray.material.uniforms.uCoolColor.value.copy(skyHorizon);
    },
    update(ctx) {
      sky.position.copy(ctx.camPos);
      skyMat.uniforms.uTime.value = ctx.time;
      skyMat.uniforms.uTravelZ.value = ctx.travelZ;
      skyMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      skyMat.uniforms.uPortalOpen.value = ctx.portalOpen;
      if (ctx.renderer && ctx.camera) {
        skyProbe.mesh.position.copy(sky.position);
        const prev = ctx.renderer.getRenderTarget();
        ctx.renderer.setRenderTarget(skyProbe.target);
        ctx.renderer.render(skyProbe.scene, ctx.camera);
        ctx.renderer.setRenderTarget(prev);
        skyBehindU.uSkyVP.value.multiplyMatrices(ctx.camera.projectionMatrix, ctx.camera.matrixWorldInverse);
        skyBehindU.uSkyOn.value = 1;
      }

      oceanMat.uniforms.uTime.value = ctx.time;
      oceanMat.uniforms.uTravelZ.value = ctx.travelZ;
      oceanMat.uniforms.uBoost.value = ctx.boost;
      oceanMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      oceanMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      if (oceanRuins.mesh.visible) {
        oceanRuins.update(ctx);
        const pArr = oceanMat.uniforms.uPylons.value;
        const recs = oceanRuins.records;
        const sc = oceanRuins.getScatter();
        for (let i = 0; i < recs.length; i++) {
          const r = recs[i];
          const pz = (((r.z + ctx.travelZ + 540.0) % 575.0) + 575.0) % 575.0 - 540.0;
          let px = r.x + r.scatterX * sc;
          if (Math.abs(px) < 24.0) px = Math.sign(r.x) * 24.0;
          pArr[i].set(px, pz, r.sx * 0.5, Math.max(8.0, r.sy - 24.0));
        }
      }
      if (waterspout.mesh.visible) waterspout.update(ctx);
      if (icebergs.mesh.visible) icebergs.update(ctx);
      if (jellyfish.mesh.visible) jellyfish.update(ctx);
      if (waterFog.mesh.visible) waterFog.update(ctx);

      spray.material.uniforms.uTime.value = ctx.time;
      spray.material.uniforms.uTravelZ.value = ctx.travelZ;
      spray.material.uniforms.uBoost.value = ctx.boost;
      spray.material.uniforms.uPortalPos.value.copy(ctx.portalPos);
      spray.material.uniforms.uPortalOpen.value = ctx.portalOpen;

      // Render quarter-res planar reflection of 3D structures & portal above seaLevel (skips sky & ocean!)
      const hasStructures = oceanRuins.mesh.visible || icebergs.mesh.visible || waterspout.mesh.visible || ctx.portalOpen > 0.005;
      if (hasStructures && ctx.renderer && ctx.camera) {
        const renderer = ctx.renderer;
        const cam = ctx.camera;
        const seaY = oceanMat.uniforms.uSeaLevel.value;

        // Resize quarter-res targets lazily if viewport changed
        const rw = Math.max(160, Math.round(renderer.domElement.width * 0.5));
        const rh = Math.max(100, Math.round(renderer.domElement.height * 0.5));
        if (rtRefl.width !== rw || rtRefl.height !== rh) {
          rtRefl.setSize(rw, rh);
          rtNextRefl.setSize(rw, rh);
        }

        // Exact right-handed mirror camera across y = seaY (zero flipped triangle winding!)
        reflCamera.fov = cam.fov;
        reflCamera.aspect = cam.aspect;
        reflCamera.near = cam.near;
        reflCamera.far = cam.far;
        reflCamera.updateProjectionMatrix();

        reflFwd.set(0, 0, -1).applyQuaternion(cam.quaternion);
        reflUp.set(0, 1, 0).applyQuaternion(cam.quaternion);
        reflCamera.position.set(cam.position.x, 2.0 * seaY - cam.position.y, cam.position.z);
        reflFwd.y = -reflFwd.y;
        reflUp.set(-reflUp.x, reflUp.y, -reflUp.z);
        reflCamera.up.copy(reflUp);
        reflTarget.copy(reflCamera.position).add(reflFwd);
        reflCamera.lookAt(reflTarget);
        reflCamera.updateMatrixWorld(true);
        oceanMat.uniforms.uReflVP.value.multiplyMatrices(reflCamera.projectionMatrix, reflCamera.matrixWorldInverse);

        const prevTarget = renderer.getRenderTarget();
        const prevScissor = renderer.getScissorTest();
        renderer.getClearColor(prevClearCol);
        const prevClearAlpha = renderer.getClearAlpha();

        // Optically accurate through-portal reflection on the ocean waves (scissored to portal box; skipped when too far or past bottom of screen)
        let reflNextTex = null;
        if (ctx.nextScene && ctx.portalOpen > 0.01 && ctx.portalSystem && -ctx.portalPos.z < 120.0 && -ctx.portalPos.z > 24.0) {
          const p = ctx.portalPos;
          const ps = ctx.portalScale ?? 20;
          const shape = ctx.portalShape;
          const radX = shape ? ps * 1.16 * (shape === "monolith" ? 0.34 : shape === "square" ? 0.96 : 1.08) : ps * 1.25;
          const radY = shape ? ps * 1.16 * (shape === "monolith" ? 1.09 : shape === "square" ? 0.96 : 1.08) : ps * 1.25;
          // The reflection pass discards the portal below seaY - 0.35, so the box starts there
          const y0 = Math.max(p.y - radY, seaY - 0.35);
          const y1 = Math.max(p.y + radY, y0 + 0.01);
          let minX = 1, maxX = -1, minY = 1, maxY = -1;
          const useScissor = (-p.z > 20.0);
          if (useScissor) {
            for (let cx = -1; cx <= 1; cx += 2) {
              for (let cy = -1; cy <= 1; cy += 2) {
                reflProj.set(p.x + cx * radX, cy < 0 ? y0 : y1, p.z).project(reflCamera);
                if (reflProj.x < minX) minX = reflProj.x;
                if (reflProj.x > maxX) maxX = reflProj.x;
                if (reflProj.y < minY) minY = reflProj.y;
                if (reflProj.y > maxY) maxY = reflProj.y;
              }
            }
          }
          const sx = useScissor ? Math.max(0, Math.floor(((minX * 0.5 + 0.5) - 0.04) * rw)) : 0;
          const sy = useScissor ? Math.max(0, Math.floor(((minY * 0.5 + 0.5) - 0.04) * rh)) : 0;
          const ex = useScissor ? Math.min(rw, Math.ceil(((maxX * 0.5 + 0.5) + 0.04) * rw)) : rw;
          const ey = useScissor ? Math.min(rh, Math.ceil(((maxY * 0.5 + 0.5) + 0.04) * rh)) : rh;
          if (ex > sx + 1 && ey > sy + 1) {
            rtNextRefl.scissor.set(sx, sy, ex - sx, ey - sy);
            rtNextRefl.scissorTest = useScissor;
            renderer.setRenderTarget(rtNextRefl);
            renderer.setClearColor(0x000000, 1.0);
            renderer.clear(true, true, false);
            renderer.render(ctx.nextScene, reflCamera);
            rtNextRefl.scissorTest = false;
            reflNextTex = rtNextRefl.texture;
          }
        }

        // Temporarily hide sky, ocean, underwater & mist so only above-water structures + portal render into rtRefl
        const skyVis = sky.visible;
        const oceanVis = ocean.visible;
        const jellyVis = jellyfish.mesh.visible;
        const fogVis = waterFog.mesh.visible;
        const sprayVis = spray.mesh.visible;
        sky.visible = false;
        ocean.visible = false;
        jellyfish.mesh.visible = false;
        waterFog.mesh.visible = false;
        spray.mesh.visible = false;
        oceanRuins.setClipBelow(true);
        icebergs.setClipBelow(true);
        if (ctx.portalSystem) {
          ctx.portalSystem.setReflPass(true, reflNextTex, rw, rh, seaY - 0.35);
        }

        renderer.setScissorTest(false);
        renderer.setRenderTarget(rtRefl);
        renderer.setClearColor(0x000000, 0.0);
        renderer.clear(true, true, false);
        renderer.render(scene, reflCamera);

        renderer.setRenderTarget(prevTarget);
        renderer.setScissorTest(prevScissor);
        renderer.setClearColor(prevClearCol, prevClearAlpha);

        sky.visible = skyVis;
        ocean.visible = oceanVis;
        jellyfish.mesh.visible = jellyVis;
        waterFog.mesh.visible = fogVis;
        spray.mesh.visible = sprayVis;
        oceanRuins.setClipBelow(false);
        icebergs.setClipBelow(false);
        if (ctx.portalSystem) ctx.portalSystem.setReflPass(false);
        oceanMat.uniforms.uHasRefl.value = 1.0;
      } else {
        oceanMat.uniforms.uHasRefl.value = 0.0;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// WORLD 3: CLOUDS (High-Altitude Stratosphere, 3D Volumetric Aurora Curtains & Cirrus Shelves)
// ---------------------------------------------------------------------------

// Poses of the floating concrete pieces, shared by their own shaders and by the tether ropes hanging from them
const FLOAT_POSE_GLSL = /* glsl */ `
mat3 rotAxisX(float a) { float c = cos(a), s = sin(a); return mat3(1.0, 0.0, 0.0, 0.0, c, -s, 0.0, s, c); }
mat3 rotAxisY(float a) { float c = cos(a), s = sin(a); return mat3(c, 0.0, -s, 0.0, 1.0, 0.0, s, 0.0, c); }
mat3 rotAxisZ(float a) { float c = cos(a), s = sin(a); return mat3(c, -s, 0.0, s, c, 0.0, 0.0, 0.0, 1.0); }
// Cylinders: along the flight path, slightly tipped, swaying on their tethers
void cylPose(vec4 P, vec4 S, float t, float travelZ, float deckY, out mat3 R, out vec3 C, out float z) {
  z = mod(P.z + travelZ + 980.0, 1120.0) - 980.0;
  float roll = P.w + sin(t * 0.12 + P.w * 2.0) * 0.05;
  float pitch = (fract(P.w * 5.3) - 0.5) * 0.16 + sin(t * 0.09 + P.w) * 0.015;
  float yaw = (fract(P.w * 3.7) - 0.5) * 0.24;
  R = rotAxisY(yaw) * rotAxisX(pitch) * rotAxisZ(roll);
  C = vec3(P.x, deckY + P.y + 20.0 + sin(t * 0.28 + P.w * 1.7) * 0.65, z);
}
// Cubes: their own small tilt, any heading, turning very slowly
void cubePose(vec4 P, vec4 B, float t, float travelZ, float deckY, out mat3 R, out vec3 C, out float z) {
  z = mod(P.z + travelZ + 980.0, 1120.0) - 980.0;
  vec3 ang = (fract(B.xxx * vec3(1.3, 2.1, 0.7)) - 0.5) * vec3(0.28, 6.28, 0.28) + t * vec3(0.002, 0.006, 0.0015) * (fract(B.x * 3.3) - 0.5) * 2.0;
  R = rotAxisY(ang.y) * rotAxisX(ang.x) * rotAxisZ(ang.z);
  C = vec3(P.x, deckY + P.y + sin(t * 0.22 + B.x * 3.0) * 1.2, z);
}
`;


// Air haze for the floating pieces: thickest near the cloud deck, thinner high up, and coloured like the sky
// along the view ray, so a high piece against a dark sky doesn't turn into a flat bright cutout
const PIECE_HAZE_GLSL = /* glsl */ `
float pieceHazeAmount(float dist, float y, float deckY) {
  return smoothstep(180.0, 720.0, dist) * mix(1.0, 0.5, smoothstep(deckY + 30.0, deckY + 170.0, y));
}
vec3 pieceHazeColor(vec3 worldPos, vec3 skyHorizon, vec3 skyZenith, vec3 limbCol) {
  vec3 rd = normalize(worldPos - cameraPosition);
  return mix(skyHorizon * 0.82 + limbCol * 0.24, skyZenith * 1.4 + skyHorizon * 0.35, pow(clamp(rd.y * 2.2, 0.0, 1.0), 0.6));
}
`;

function createCloudsWorld() {
  const scene = new Scene();
  let cloudWind = 3;

  // 1. Stratosphere Sky + 36-step 3D Volumetric Aurora Curtains + Curved Limb + Raymarched Noctilucent Cirrus Sea
  const skyGeo = new SphereGeometry(650, 48, 32);
  const skyMat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -90) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSkyZenith: { value: new Color(0.004, 0.009, 0.024) },
      uSkyHorizon: { value: new Color(0.04, 0.14, 0.24) },
      uLimbCol: { value: new Color(0.18, 0.62, 0.85) },
      uAuroraLow: { value: new Color(0.12, 1.35, 0.62) },
      uAuroraMid: { value: new Color(0.14, 0.88, 1.15) },
      uAuroraHigh: { value: new Color(0.78, 0.18, 0.65) },
      uAuroraScale: { value: 1.0 },
      uAuroraIntensity: { value: 1.25 },
      uAuroraShift: { value: 0.0 },
      uDeckY: { value: -12.0 },
      uSunLimb: { value: 0.0 },
      uCloudDrift: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform vec3 uLimbCol;
      uniform vec3 uAuroraLow;
      uniform vec3 uAuroraMid;
      uniform vec3 uAuroraHigh;
      uniform float uAuroraScale;
      uniform float uAuroraIntensity;
      uniform float uAuroraShift;
      uniform float uDeckY;
      uniform float uSunLimb;
      uniform float uCloudDrift;
      varying vec3 vDir;
      ${NOISE_GLSL}

      // Soft wide atmospheric aurora sky-glow (the crisp dancing pleated curtains are true 3D silk ribbons!)
      vec3 evalAuroraAmbientGlow(vec3 d, float t, float shift) {
        if (d.y < 0.0) return vec3(0.0);
        vec2 suv = d.xz / (d.y + 0.35);
        float w1 = fbm2(suv * 0.45 + vec2(t * 0.025 + shift, -t * 0.015));
        float w2 = fbm2(suv * 0.95 - vec2(w1 * 0.9, t * 0.02));
        float band = smoothstep(0.02, 0.28, d.y) * smoothstep(0.88, 0.25, d.y) * smoothstep(0.32, 0.84, w1 * 0.6 + w2 * 0.4);
        vec3 col = mix(uAuroraLow * 0.55, uAuroraHigh * 0.65, smoothstep(0.18, 0.68, d.y));
        return col * band * 0.24 * uAuroraIntensity;
      }

      // Billowing cloud deck: rounded domes and deep valleys, carried by the wind, slowly boiling
      float sampleCirrusSea(vec3 p, float yMin, float yMax, float t, float travelZ) {
        float hFrac = clamp((p.y - yMin) / max(yMax - yMin, 1.0), 0.0, 1.0);
        if (hFrac <= 0.0 || hFrac >= 1.0) return 0.0;
        vec2 wuv = vec2(p.x - uCloudDrift, p.z - travelZ);
        vec2 q = wuv * 0.010;
        float macro = fbm2(q);
        float puffDom = fbm2(q * 2.2 + vec2(macro * 1.1, -t * 0.03));
        float rounded = smoothstep(0.16, 0.86, macro * 0.6 + puffDom * 0.4);
        float cloudTop = clamp(0.12 + pow(rounded, 0.8) * 0.8, 0.1, 0.95);
        float d = smoothstep(cloudTop + 0.16, cloudTop - 0.22, hFrac) * smoothstep(0.0, 0.12, hFrac);
        if (d <= 0.002) return 0.0;
        float puff = fbm3(vec3(wuv * 0.034, hFrac * 2.6 - t * 0.05));
        float wisp = fbm3(vec3(wuv * 0.08, hFrac * 4.6 - t * 0.09));
        float erode = ((1.0 - puff) * 0.65 + (1.0 - wisp) * 0.35) * smoothstep(0.2, 0.92, hFrac);
        return clamp((d - erode * 0.55) * 1.6, 0.0, 1.0);
      }

      void main() {
        vec3 d = normalize(vDir);
        float elev = max(d.y, 0.0);

        // Interleaved gradient noise jitter eliminates 4x4 Bayer hatching on volumetric cloud domes
        float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));

        // Deep stratosphere zenith -> curved atmospheric horizon glow
        vec3 col = mix(uSkyHorizon, uSkyZenith, pow(clamp(elev * 2.4, 0.0, 1.0), 0.52));

        // Crisp luminous curved planetary limb airglow right along the horizon
        float limb = exp(-abs(d.y + 0.012) * 16.0);
        float limbWide = exp(-abs(d.y + 0.005) * 6.0);
        col += uLimbCol * (limb * 0.22 + limbWide * 0.3);

        // Optional low polar twilight sun glow along the limb
        if (uSunLimb > 0.01) {
          vec3 sunDir = normalize(vec3(0.28, 0.04, -0.96));
          float sa = max(dot(d, sunDir), 0.0);
          col += uLimbCol * (0.35 * pow(sa, 8.0) + 0.85 * pow(sa, 64.0)) * uSunLimb;
        }

        if (d.y > -0.02) {
          // Crisp high-altitude astrophotography starfield (two magnitude tiers)
          float st1 = starLayer(d, 165.0, 0.925, uTime);
          float st2 = starLayer(d, 310.0, 0.945, uTime * 1.3);
          float starFade = smoothstep(0.01, 0.22, d.y);
          vec3 sTint = mix(vec3(0.75, 0.88, 1.0), vec3(1.0, 0.88, 0.74), hash13(floor(d * 165.0)));
          col += sTint * (st1 * 3.2 + st2 * 1.6) * starFade;

          // Soft ambient aurora sky-wash behind the 3D pleated silk curtains
          col += evalAuroraAmbientGlow(d, uTime, uAuroraShift);

          // Subtle shooting meteor streaking occasionally across upper stratosphere
          float mCycle = floor(uTime * 0.35);
          float mT = fract(uTime * 0.35);
          if (mT < 0.22) {
            float mSeed = hash12(vec2(mCycle, 7.1));
            vec2 mStart = vec2((mSeed - 0.5) * 1.2, 0.25 + fract(mSeed * 5.3) * 0.35);
            vec2 mDir = normalize(vec2(mSeed > 0.5 ? 0.85 : -0.85, -0.45));
            vec2 mHead = mStart + mDir * (mT * 2.2);
            vec2 mRel = d.xy - mHead;
            float along = dot(mRel, -mDir);
            float perp = abs(dot(mRel, vec2(-mDir.y, mDir.x)));
            float streak = exp(-perp * 380.0) * smoothstep(0.0, 0.015, along) * smoothstep(0.18, 0.0, along) * smoothstep(0.22, 0.04, mT);
            col += vec3(0.85, 0.96, 1.0) * streak * 2.4 * step(0.0, -d.z);
          }
        }

        // Lower volumetric stratosphere cumulus & cirrus cloud sea (aurora-lit from above with 3D self-shadowing!)
        if (d.y < -0.002) {
          float yTop = uDeckY + 16.0;
          float yBot = uDeckY - 30.0;
          float tEnter = max((yTop - cameraPosition.y) / d.y, 0.0);
          float tExit = min((yBot - cameraPosition.y) / d.y, min(tEnter + 240.0, 950.0));
          if (tExit > tEnter + 0.5) {
            const int SEA_STEPS = 28;
            float dt = (tExit - tEnter) / float(SEA_STEPS);
            vec3 auroraBounce = mix(uAuroraLow, uAuroraMid, 0.42) * 0.62 + uAuroraHigh * 0.22;

            vec3 accum = vec3(0.0);
            float trans = 1.0;
            for (int i = 0; i < SEA_STEPS; i++) {
              if (trans < 0.035) break;
              float t = tEnter + (float(i) + ign) * dt;
              vec3 p = cameraPosition + d * t;
              float dens = sampleCirrusSea(p, yBot, yTop, uTime, uTravelZ);
              if (dens > 0.005) {
                float stepA = 1.0 - exp(-dens * 0.32 * dt);
                float hNorm = clamp((p.y - yBot) / (yTop - yBot), 0.0, 1.0);
                // Fast upward optical-depth self-shadowing (skip second tap in distant aerial haze)
                float up1 = sampleCirrusSea(p + vec3(0.0, 4.4, 0.0), yBot, yTop, uTime, uTravelZ);
                float up2 = t < 260.0 ? sampleCirrusSea(p + vec3(0.0, 8.8, 0.0), yBot, yTop, uTime, uTravelZ) : up1 * 0.7;
                // Strong self-shadowing so the billows read with relief under the aurora
                float sunVis = exp(-(up1 * 3.0 + up2 * 2.2));
                float powder = 1.0 - exp(-dens * 2.8);
                float aurPool = 0.25 + 0.75 * pow(0.5 + 0.5 * sin(p.x * 0.024 + (p.z - uTravelZ) * 0.012 + uTime * 0.32 + uAuroraShift), 1.6);
                vec3 cloudShadow = uSkyZenith * 0.15 + uSkyHorizon * 0.025;
                vec3 cloudCrown = uSkyHorizon * 0.3 + auroraBounce * (0.3 + 1.3 * aurPool) * uAuroraIntensity * 0.5 + uLimbCol * 0.1;
                vec3 cloudLit = mix(cloudShadow, cloudCrown, clamp(sunVis * (0.20 + 0.80 * pow(hNorm, 1.25)) * (0.50 + 0.50 * powder), 0.0, 1.0));

                if (uPortalOpen > 0.01) {
                  float pDist = length(uPortalPos - p);
                  cloudLit += uAccent * 0.75 * exp(-pDist * 0.014) * hNorm * uPortalOpen;
                }

                float aerial = smoothstep(140.0, 640.0, t);
                vec3 sampleCol = mix(cloudLit, uSkyHorizon * 0.6 + uLimbCol * 0.12, aerial);
                accum += trans * stepA * sampleCol;
                trans *= (1.0 - stepA);
              }
            }
            vec3 deepBase = mix(uSkyZenith * 0.5, uSkyHorizon * 0.6 + uLimbCol * 0.12, smoothstep(140.0, 560.0, tExit));
            vec3 seaCol = accum + deepBase * trans;
            col = mix(col, seaCol, smoothstep(0.0, -0.11, d.y));
          }
        }

        if (uPortalOpen > 0.005) {
          vec3 pDir = normalize(uPortalPos);
          float pAlign = max(dot(d, pDir), 0.0);
          col += uAccent * 0.65 * pow(pAlign, 10.0) * uPortalOpen;
          col += (uAccent + vec3(0.55)) * pow(pAlign, 85.0) * 1.4 * uPortalOpen;
        }
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const sky = new Mesh(skyGeo, skyMat);
  sky.renderOrder = 0;
  scene.add(sky);

  // 1b. Five Grand Sweeping 3D Volumetric Aurora Silk Curtains arcing across the stratosphere sky!
  //     Zero raymarch stippling, true grazing-angle fold brightening, crisp dancing geomagnetic ray pleats,
  //     and authentic physical altitude color gradient (nitrogen-pink lip -> blazing emerald -> cyan -> crimson/violet crown)
  const auroraGroup = new Object3D();
  const auroraMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: false,
    side: DoubleSide,
    blending: AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uAuroraLow: { value: new Color(0.12, 1.35, 0.62) },
      uAuroraMid: { value: new Color(0.14, 0.88, 1.15) },
      uAuroraHigh: { value: new Color(0.78, 0.18, 0.65) },
      uAuroraIntensity: { value: 1.25 },
      uAuroraShift: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aRibbon; // zCenter, baseY, height, seed
      attribute vec3 aCurve;  // spanX, bendZ, freq
      uniform float uTime;
      uniform float uTravelZ;
      uniform float uAuroraShift;
      varying vec2 vUv;
      varying vec3 vNormal;
      varying vec3 vWorldPos;
      varying float vSeed;

      // Compute sinuous 3D ribbon spine position at arc parameter u in [0, 1]
      vec2 ribbonSpine(float u, float spanX, float bendZ, float freq, float seed, float t) {
        float s = u * 2.0 - 1.0; // -1 .. +1
        float ph = seed + uAuroraShift * 0.7;
        // Grand sweeping S-curves + secondary dancing geomagnetic folds
        float x = s * spanX + sin(s * freq * 1.4 + t * 0.22 + ph) * 32.0;
        float z = sin(s * freq + t * 0.32 + ph) * bendZ
                + cos(s * freq * 2.35 - t * 0.28 + ph * 1.7) * (bendZ * 0.42)
                + sin(s * freq * 4.4 + t * 0.42 + ph * 2.3) * (bendZ * 0.16);
        return vec2(x, z);
      }

      void main() {
        vUv = uv;
        vSeed = aRibbon.w;
        float u = uv.x;
        float v = uv.y; // 0 (bottom blazing curtain edge) .. 1 (tall fading upper rays)

        vec2 sp0 = ribbonSpine(u, aCurve.x, aCurve.y, aCurve.z, aRibbon.w, uTime);
        vec2 sp1 = ribbonSpine(u + 0.004, aCurve.x, aCurve.y, aCurve.z, aRibbon.w, uTime);
        vec2 tang = normalize(sp1 - sp0);
        // Horizontal surface normal of the silk curtain (used for true grazing-angle fold glow!)
        vec3 n = normalize(vec3(-tang.y, 0.0, tang.x));

        // Gentle vertical wave along the bottom border + subtle upward magnetic-field flare
        float botWave = sin(u * 9.0 + uTime * 0.35 + aRibbon.w) * 7.0 + cos(u * 17.0 - uTime * 0.48 + aRibbon.w) * 3.5;
        float y = aRibbon.y + botWave * (1.0 - v * 0.5) + v * aRibbon.z;
        // Slight outward lean with altitude along Earth's magnetic field lines
        vec2 lean = vec2(-tang.y, tang.x) * (v * v * 14.0);

        vec3 wp = vec3(sp0.x + lean.x, y, aRibbon.x + sp0.y + lean.y);
        // Keep curtains anchored around cameraPosition.xz so they soar eternally across the stratosphere
        wp.x += cameraPosition.x * 0.35;
        wp.y += cameraPosition.y * 0.25;

        vNormal = n;
        vWorldPos = wp;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uAuroraLow;
      uniform vec3 uAuroraMid;
      uniform vec3 uAuroraHigh;
      uniform float uAuroraIntensity;
      varying vec2 vUv;
      varying vec3 vNormal;
      varying vec3 vWorldPos;
      varying float vSeed;
      ${NOISE_GLSL}

      void main() {
        float u = vUv.x;
        float v = vUv.y;

        // Smooth taper at both horizon ends of the ribbon
        float endFade = smoothstep(0.0, 0.14, u) * smoothstep(1.0, 0.86, u);
        if (endFade < 0.005) discard;

        // Multi-scale vertical geomagnetic ray pleats dancing smoothly along the silk curtain
        float drift = uTime * 0.08 + vSeed * 1.3;
        float pleat1 = fbm2(vec2(u * 14.0 + drift, v * 0.75 + vSeed));
        float pleat2 = vnoise2(vec2(u * 42.0 - uTime * 0.22 + vSeed * 3.1, v * 0.45));
        // Irregular rays: noise instead of a regular sine, so the curtain doesn't read as evenly spaced streaks
        float fineRays = pow(vnoise2(vec2(u * 160.0 + pleat1 * 6.0 - uTime * 0.6 + vSeed * 7.0, v * 0.6)), 2.0);
        // Gaps break each curtain into separate folded ribbons
        float breaks = smoothstep(0.22, 0.72, fbm2(vec2(u * 4.0 + uTime * 0.03 + vSeed * 2.7, v * 1.6 + vSeed)) + (pleat2 - 0.5) * 0.25);
        float curtainMask = smoothstep(0.25, 0.8, pleat1) * (0.42 + 0.58 * pleat2) * (0.45 + 0.85 * fineRays) * breaks;

        // Iconic sharp blazing lower aurora rim + tall silky upward-fading light rays
        float lowRimD = (v - 0.085) / 0.055;
        float lowRim = exp(-lowRimD * lowRimD) * 1.65;
        float bodyPlume = smoothstep(0.01, 0.14, v) * pow(max(1.0 - v, 0.0), 1.55) * 1.15;
        // Individual vertical rays shoot taller where fineRays peaks!
        float tallRays = smoothstep(0.06, 0.22, v) * pow(max(1.0 - v, 0.0), 0.75) * fineRays * pleat2 * 0.72;
        float vertProfile = lowRim + bodyPlume + tallRays;

        // Physical grazing-angle silk-fold intensity: when the curved curtain turns edge-on to camera, optical depth stacks up!
        vec3 N = normalize(vNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);
        float ndv = abs(dot(N, V));
        float foldBoost = 0.55 + 1.35 * pow(1.0 - ndv, 2.2);

        // Authentic physical altitude emission gradient:
        //   very bottom lip (nitrogen pink/violet hint) -> blazing emerald/low -> cyan/mid -> crimson/violet upper crown
        vec3 baseCol = mix(uAuroraLow, uAuroraMid, smoothstep(0.14, 0.52, v));
        baseCol = mix(baseCol, uAuroraHigh, smoothstep(0.46, 0.88, v));
        // Subtle nitrogen magenta-pink spark right on the sharpest bottom fringe during intense folds
        float nitroD = (v - 0.032) / 0.022;
        float nitroFringe = exp(-nitroD * nitroD) * smoothstep(0.45, 0.85, pleat1);
        baseCol += vec3(0.95, 0.18, 0.58) * nitroFringe * 0.65;

        // Ragged lower edge: the curtain frays in instead of starting on a straight line
        float edgeN = vnoise2(vec2(u * 38.0 + uTime * 0.12 + vSeed * 5.0, vSeed));
        float bottomFade = smoothstep(0.01 + edgeN * 0.05, 0.07 + edgeN * 0.07, v);
        vec3 col = baseCol * curtainMask * vertProfile * foldBoost * endFade * bottomFade * uAuroraIntensity * 0.52;
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  // 5 layered grand ribbons at staggered depths (-115 to -360) curving across the sky
  const ribbonSpecs = [
    { z: -150, baseY: 16, height: 115, spanX: 220, bendZ: 95, freq: 3.4, seed: 0.4 },
    { z: -230, baseY: 20, height: 145, spanX: 280, bendZ: 120, freq: 2.9, seed: 2.1 },
    { z: -300, baseY: 18, height: 165, spanX: 330, bendZ: 135, freq: 3.6, seed: 4.3 },
    { z: -370, baseY: 22, height: 185, spanX: 380, bendZ: 140, freq: 3.1, seed: 6.2 },
    { z: -190, baseY: 28, height: 130, spanX: 240, bendZ: 105, freq: 4.2, seed: 8.5 },
  ];
  const rGeo = new PlaneGeometry(1, 1, 140, 20);
  const rMesh = new InstancedMesh(rGeo, auroraMat, ribbonSpecs.length);
  rMesh.frustumCulled = false;
  rMesh.renderOrder = 1;
  const aRibbon = new Float32Array(ribbonSpecs.length * 4);
  const aCurve = new Float32Array(ribbonSpecs.length * 3);
  const rDummy = new Object3D();
  for (let i = 0; i < ribbonSpecs.length; i++) {
    const s = ribbonSpecs[i];
    aRibbon[i * 4] = s.z; aRibbon[i * 4 + 1] = s.baseY; aRibbon[i * 4 + 2] = s.height; aRibbon[i * 4 + 3] = s.seed;
    aCurve[i * 3] = s.spanX; aCurve[i * 3 + 1] = s.bendZ; aCurve[i * 3 + 2] = s.freq;
    rDummy.position.set(0, 0, 0); rDummy.updateMatrix();
    rMesh.setMatrixAt(i, rDummy.matrix);
  }
  rGeo.setAttribute("aRibbon", new InstancedBufferAttribute(aRibbon, 4));
  rGeo.setAttribute("aCurve", new InstancedBufferAttribute(aCurve, 3));
  auroraGroup.add(rMesh);
  scene.add(auroraGroup);

  // 1c. Massive Floating Cracked-Concrete Cylinders aligned along Z (direction of travel!)
  //     with chamfered brutalist ends, object-locked 3D Voronoi structural cracks, and faked scene Global Illumination
  //     (overhead aurora GI + upward cloud-sea bounce GI + planetary limb wrap + portal bounce)
  const cylGeo = new CylinderGeometry(1, 1, 1, 56, 36, false);
  cylGeo.rotateX(Math.PI / 2); // Align long axis along Z (direction of travel)
  {
    const pos = cylGeo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      let x = pos.getX(i);
      let y = pos.getY(i);
      let z = pos.getZ(i);
      const r = Math.hypot(x, y);
      const az = Math.abs(z);
      const ang = Math.atan2(y, x);
      // Chamfered concrete edge at both ends + subtle brutalist chipped rim irregularity
      if (az > 0.455 && r > 0.86) {
        const edgeT = (az - 0.455) / 0.045;
        const chip = 0.012 * Math.sin(ang * 7.0 + z * 5.0) * Math.cos(ang * 13.0 - z * 3.0);
        const shrink = 1.0 - edgeT * 0.045 + chip * edgeT;
        x *= shrink;
        y *= shrink;
      }
      // Clean flat brutalist end-cap (with chamfered outer rim above, zero center-pole fan pinch)
      // Subtle recessed architectural formwork rings along the barrel
      if (az < 0.46 && r > 0.95) {
        const ring = Math.abs(((z + 0.5) * 8.0) % 1.0 - 0.5);
        if (ring < 0.045) {
          const groove = (1.0 - ring / 0.045) * 0.014;
          x *= (1.0 - groove);
          y *= (1.0 - groove);
        }
      }
      pos.setXYZ(i, x, y, z);
    }
    cylGeo.computeVertexNormals();
  }

  // Colossal concrete cylinders floating above the cloud deck, scattered on both sides of the flight path
  // (own LCG, so it doesn't shift the seeded sequence)
  const cylSpecs = [];
  {
    let st = 7654321;
    const rnd = () => ((st = (st * 1103515245 + 12345) % 2147483648) / 2147483648);
    const COUNT = 4;
    for (let i = 0; i < COUNT; i++) {
      const side = i % 2 === 0 ? 1 : -1;
      const far = rnd() < 0.35;
      const r = far ? 14 + rnd() * 8 : 7 + rnd() * 8;
      const len = (far ? 160 : 90) + rnd() * 110;
      const seed = 0.5 + rnd() * 9;
      // Same yaw as the vertex shader; the nearest end stays well clear of the flight path
      const yaw = ((seed * 3.7) % 1 - 0.5) * 0.24;
      const reach = Math.abs(Math.sin(yaw)) * len * 0.5 + Math.abs(Math.cos(yaw)) * r + r;
      cylSpecs.push({
        x: side * (60 + reach + rnd() * (far ? 160 : 60)),
        y: 55 + rnd() * (far ? 110 : 60),
        z: -((i + rnd() * 0.6) / COUNT) * 1120,
        r,
        len,
        lean: (rnd() < 0.5 ? -1 : 1) * (0.008 + rnd() * 0.018),
        seed,
      });
    }
  }
  const cylMesh = new InstancedMesh(cylGeo, null, cylSpecs.length);
  cylMesh.frustumCulled = false;
  cylMesh.renderOrder = 2; // Drawn AFTER distant sky (0) & aurora curtains (1) so cylinders cleanly occlude aurora without ever intersecting it!
  const aCylPos = new Float32Array(cylSpecs.length * 4);   // x, y, z, seed
  const aCylScale = new Float32Array(cylSpecs.length * 4); // radius, radius, height, lean
  const cDummy = new Object3D();
  for (let i = 0; i < cylSpecs.length; i++) {
    const s = cylSpecs[i];
    aCylPos[i * 4] = s.x; aCylPos[i * 4 + 1] = s.y; aCylPos[i * 4 + 2] = s.z; aCylPos[i * 4 + 3] = s.seed;
    aCylScale[i * 4] = s.r; aCylScale[i * 4 + 1] = s.r; aCylScale[i * 4 + 2] = s.len; aCylScale[i * 4 + 3] = s.lean;
    cDummy.position.set(0, 0, 0); cDummy.updateMatrix();
    cylMesh.setMatrixAt(i, cDummy.matrix);
  }
  cylGeo.setAttribute("aCylPos", new InstancedBufferAttribute(aCylPos, 4));
  cylGeo.setAttribute("aCylScale", new InstancedBufferAttribute(aCylScale, 4));

  const cylMat = new ShaderMaterial({
    transparent: true, // Places cylMesh in the transparent renderOrder queue (renderOrder=2) AFTER distant aurora ribbons (renderOrder=1)!
    depthWrite: true,
    depthTest: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -90) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSkyZenith: { value: new Color(0.004, 0.009, 0.024) },
      uSkyHorizon: { value: new Color(0.04, 0.14, 0.24) },
      uLimbCol: { value: new Color(0.18, 0.62, 0.85) },
      uAuroraLow: { value: new Color(0.12, 1.35, 0.62) },
      uAuroraMid: { value: new Color(0.14, 0.88, 1.15) },
      uAuroraHigh: { value: new Color(0.78, 0.18, 0.65) },
      uAuroraIntensity: { value: 1.25 },
      uAuroraShift: { value: 0.0 },
      uDeckY: skyMat.uniforms.uDeckY,
      uCloudDrift: skyMat.uniforms.uCloudDrift,
    },
    vertexShader: /* glsl */ `
      attribute vec4 aCylPos;
      attribute vec4 aCylScale;
      uniform float uTime;
      uniform float uTravelZ;
      uniform float uDeckY;
      varying vec3 vNormal;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vLocalPos;
      flat varying float vSeed;
      varying float vDist;
      varying float vZ;
      ${FLOAT_POSE_GLSL}

      void main() {
        float z;
        mat3 R;
        vec3 C;
        cylPose(aCylPos, aCylScale, uTime, uTravelZ, uDeckY, R, C, z);
        vec3 scaled = position * aCylScale.xyz;
        vec3 wp = C + R * scaled;
        vec3 n = R * normal;
        vNormal = normalize(n);
        vWorldPos = wp;
        vObjPos = scaled; // Object-locked coordinates (zero texture swimming!)
        vLocalPos = position;
        vSeed = aCylPos.w;
        vDist = length(wp - cameraPosition);
        vZ = z;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform vec3 uLimbCol;
      uniform vec3 uAuroraLow;
      uniform vec3 uAuroraMid;
      uniform vec3 uAuroraHigh;
      uniform float uAuroraIntensity;
      uniform float uAuroraShift;
      uniform float uDeckY;
      uniform float uCloudDrift;
      varying vec3 vNormal;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vLocalPos;
      flat varying float vSeed;
      varying float vDist;
      varying float vZ;
      ${NOISE_GLSL}
      ${PIECE_HAZE_GLSL}

      // 3D Voronoi edge distance for jagged branching concrete fractures
      float voronoiEdge(vec3 x) {
        vec3 n = floor(x);
        vec3 f = fract(x);
        vec3 mr = vec3(0.0);
        float md = 8.0;
        for (int k = -1; k <= 1; k++) {
          for (int j = -1; j <= 1; j++) {
            for (int i = -1; i <= 1; i++) {
              vec3 g = vec3(float(i), float(j), float(k));
              vec3 o = hash33(n + g);
              vec3 r = g + o - f;
              float d = dot(r, r);
              if (d < md) {
                md = d;
                mr = r;
              }
            }
          }
        }
        float dEdge = 8.0;
        for (int k = -1; k <= 1; k++) {
          for (int j = -1; j <= 1; j++) {
            for (int i = -1; i <= 1; i++) {
              vec3 g = vec3(float(i), float(j), float(k));
              vec3 o = hash33(n + g);
              vec3 r = g + o - f;
              if (dot(mr - r, mr - r) > 0.0001) {
                dEdge = min(dEdge, dot(0.5 * (mr + r), normalize(r - mr)));
              }
            }
          }
        }
        return dEdge;
      }

      // Sample combined brutalist concrete relief + localized structural crack height field
      float sampleConcreteHeight(vec3 p, out float crackMask, out float spallMask) {
        // Large-scale damage mask so cracks form natural structural fracture zones instead of an all-over grid
        float damageZone = smoothstep(0.42, 0.70, fbm3(p * 0.042 + vec3(3.1, 1.7, 5.9)));
        vec3 warp = vec3(
          fbm3(p * 0.22 + vec3(1.7, 9.2, 3.1)),
          fbm3(p * 0.22 + vec3(8.3, 2.8, 5.4)),
          fbm3(p * 0.22 + vec3(4.1, 6.5, 7.9))
        ) - 0.5;
        float e1 = voronoiEdge(p * 0.13 + warp * 0.58);
        float e2 = voronoiEdge(p * 0.34 + warp * 0.42 + vec3(11.3));

        // Sharp, realistic hairline & structural concrete fissures modulated by damageZone
        float bigCrack = (1.0 - smoothstep(0.002, 0.018, e1)) * (0.28 + 0.72 * damageZone);
        float fineCrack = (1.0 - smoothstep(0.002, 0.014, e2)) * 0.52 * damageZone;
        crackMask = clamp(max(bigCrack, fineCrack), 0.0, 1.0);

        // Chipped/spalled pale concrete edges bordering major cracks
        spallMask = smoothstep(0.010, 0.032, e1) * smoothstep(0.075, 0.028, e1) * (0.35 + 0.65 * damageZone);

        // Porous sandy cast-concrete micro-grain & fine aggregate roughness
        float grain = fbm3(p * 1.1) * 0.50 + vnoise3(p * 4.2) * 0.30 + vnoise3(p * 11.5) * 0.20;
        return grain * 0.28 - crackMask * 0.72 - spallMask * 0.10;
      }

      void main() {
        vec3 baseN = normalize(vNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 tp = vObjPos + vec3(vSeed * 13.7, vSeed * 5.3, vSeed * 9.1);

        // Evaluate object-locked cracked concrete relief + finite-difference bump normal
        float crackMask, spallMask;
        float h0 = sampleConcreteHeight(tp, crackMask, spallMask);
        float cTmp, sTmp;
        float eps = 0.075;
        float hx = sampleConcreteHeight(tp + vec3(eps, 0.0, 0.0), cTmp, sTmp) - h0;
        float hy = sampleConcreteHeight(tp + vec3(0.0, eps, 0.0), cTmp, sTmp) - h0;
        float hz = sampleConcreteHeight(tp + vec3(0.0, 0.0, eps), cTmp, sTmp) - h0;
        vec3 grad = vec3(hx, hy, hz) / eps;
        vec3 N = normalize(baseN - (grad - baseN * dot(grad, baseN)) * 0.28);

        // Authentic brutalist poured-concrete formwork panels, per-panel batch tone, and tie-rod cone holes!
        float isBarrel = step(abs(vLocalPos.z), 0.475);
        float ang = atan(vLocalPos.y, vLocalPos.x);
        vec2 panelCoord = vec2((ang / 6.2831853 + 0.5) * 18.0, (vLocalPos.z + 0.5) * 16.0);
        vec2 panelId = floor(panelCoord);
        vec2 panelUv = fract(panelCoord);
        float panelTone = (hash12(panelId + vec2(vSeed * 7.1, 3.3)) - 0.5) * 0.13 * isBarrel;
        float ringGroove = smoothstep(0.032, 0.008, min(panelUv.y, 1.0 - panelUv.y)) * isBarrel;
        float axialSeam = smoothstep(0.026, 0.006, min(panelUv.x, 1.0 - panelUv.x)) * isBarrel;
        // Brutalist tie-rod cone holes (2 recessed pinholes per poured concrete formwork panel)
        vec2 tie1 = panelUv - vec2(0.25, 0.50);
        vec2 tie2 = panelUv - vec2(0.75, 0.50);
        float tieHole = (smoothstep(0.055, 0.022, length(tie1)) + smoothstep(0.055, 0.022, length(tie2))) * isBarrel;

        // Matte porous cement micro-texture, bug-holes (air voids), and vertical weathering streaks
        float mottling = fbm3(tp * 0.14);
        float sandGrain = vnoise3(tp * 6.5) * 0.55 + vnoise3(tp * 16.0) * 0.45;
        float airVoids = smoothstep(0.84, 0.94, vnoise3(tp * 4.8)) * 0.42;
        float streak = fbm2(vec2(vObjPos.z * 0.18 + vSeed, ang * 2.8)) * (1.0 - abs(baseN.y));

        // Realistic chalky Portland cement grey albedo (lighter & matte, subtle warm-cool mineral shift)
        vec3 cementDark = vec3(0.34, 0.345, 0.34);
        vec3 cementLight = vec3(0.56, 0.555, 0.535);
        vec3 concreteAlbedo = mix(cementDark, cementLight, smoothstep(0.24, 0.78, mottling));
        concreteAlbedo += vec3(panelTone);
        concreteAlbedo *= (0.90 + 0.18 * sandGrain) * (1.0 - airVoids) * (1.0 - streak * 0.16);
        // Lighter dusty spalled concrete right along fractured crack lips
        concreteAlbedo = mix(concreteAlbedo, vec3(0.68, 0.68, 0.66), spallMask * 0.52);

        // Crevice AO for cracks, formwork seams, tie-rod holes, and chamfered end-cap rim
        float endRimAO = 1.0 - smoothstep(0.84, 0.96, length(vLocalPos.xy)) * step(0.46, abs(vLocalPos.z)) * 0.24;
        float ao = (1.0 - crackMask * 0.82) * (1.0 - ringGroove * 0.42) * (1.0 - axialSeam * 0.28) * (1.0 - tieHole * 0.68) * endRimAO;
        concreteAlbedo *= mix(0.24, 1.0, ao);

        // =====================================================================
        // FAKED GLOBAL ILLUMINATION (Multi-Hemisphere Scene Radiance Transfer)
        // =====================================================================
        // 1. Overhead Aurora Curtain GI (animated in sync with the live northern lights above!)
        float aurPhase = sin(vWorldPos.x * 0.018 + (vWorldPos.z - uTravelZ) * 0.008 + uTime * 0.32 + uAuroraShift);
        float aurBand = 0.5 + 0.5 * aurPhase;
        vec3 auroraTopGI = mix(uAuroraLow, mix(uAuroraMid, uAuroraHigh, 0.42), aurBand) * (0.42 + 0.58 * uAuroraIntensity);
        auroraTopGI = mix(auroraTopGI, vec3(dot(auroraTopGI, vec3(0.3, 0.5, 0.2))), 0.45);
        vec3 upperIrrad = mix(uSkyZenith * 1.6 + vec3(0.05), auroraTopGI * 0.62, 0.72);
        float upWrap = pow(clamp(N.y * 0.55 + 0.45, 0.0, 1.0), 1.30);

        // 2. Lower Cloud-Sea Bounce GI (aurora-lit cloud deck below bouncing soft diffuse light upward onto the belly!)
        vec3 cloudBounceCol = uSkyHorizon * 0.62 + mix(uAuroraLow, uAuroraMid, 0.45) * 0.34 * uAuroraIntensity + uLimbCol * 0.24;
        float downWrap = pow(clamp(-N.y * 0.65 + 0.35, 0.0, 1.0), 1.40);

        // 3. Horizon Planetary Limb Wrap GI (luminous airglow wrapping around the left/right flanks)
        float horizBand = exp(-abs(N.y) * 2.4);
        vec3 limbIrrad = (uLimbCol * 0.50 + uSkyHorizon * 0.50) * horizBand;

        // 4. Matte Oren-Nayar-like broad diffuse key (zero plastic/wet shine — authentic dry chalky concrete!)
        vec3 aurDir = normalize(vec3(sin(uTime * 0.14 + uAuroraShift) * 0.45, 0.78, -0.45));
        float ndlAur = max(dot(N, aurDir), 0.0);
        float rimDust = pow(1.0 - max(dot(N, V), 0.0), 3.6) * (0.18 + 0.24 * spallMask);

        vec3 indirectGI = upperIrrad * upWrap * 0.90 + cloudBounceCol * downWrap * 0.68 + limbIrrad * 0.46;
        vec3 col = concreteAlbedo * (indirectGI * 0.85 + auroraTopGI * ndlAur * 0.38 + vec3(0.05)) * (0.36 + 0.64 * ao);
        col += mix(uLimbCol, auroraTopGI, 0.55) * rimDust * ao;

        // 5. Real-time Portal GI Bounce when a portal is open ahead
        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          vec3 pDir = toP / max(pDist, 0.001);
          float pWrap = max(dot(N, pDir), 0.0);
          float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0012);
          col += concreteAlbedo * uAccent * 3.4 * pWrap * pAtten * uPortalOpen * ao;
        }

        // Atmospheric stratosphere distance haze blending smoothly into the horizon airglow
        float farAlpha = smoothstep(-975.0, -760.0, vZ);
        if (farAlpha < 0.005) discard;
        float fog = pieceHazeAmount(vDist, vWorldPos.y, uDeckY);
        vec3 fogCol = pieceHazeColor(vWorldPos, uSkyHorizon, uSkyZenith, uLimbCol) + auroraTopGI * 0.06;
        col = mix(col, fogCol, fog);

        // The base sinks into the cloud deck: darker cloud colour toward the billow tops, then dissolved into them
        float billow = fbm2(vec2(vWorldPos.x - uCloudDrift, vWorldPos.z - uTravelZ) * 0.02 + vec2(uTime * 0.02, 0.0));
        float top = uDeckY + 4.0 + billow * 10.0;
        float mist = 1.0 - smoothstep(top - 10.0, top + 6.0, vWorldPos.y);
        vec3 mistCol = mix(uSkyZenith * 0.5 + uSkyHorizon * 0.3, fogCol, fog);
        col = mix(col, mistCol, mist * 0.8);
        float sink = smoothstep(top - 18.0, top - 4.0, vWorldPos.y);
        if (farAlpha * sink < 0.005) discard;

        gl_FragColor = vec4(col, farAlpha * sink);
      }
    `,
  });
  cylMesh.material = cylMat;
  scene.add(cylMesh);

  // Floating concrete cubes, tumbling very slowly, with softened edges
  const islandGeo = new BoxGeometry(1, 1, 1, 24, 24, 24);
  {
    const pos = islandGeo.attributes.position;
    const nrm = islandGeo.attributes.normal;
    const R = 0.035, H = 0.5 - R;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const ix = Math.max(-H, Math.min(H, x)), iy = Math.max(-H, Math.min(H, y)), iz = Math.max(-H, Math.min(H, z));
      let dx = x - ix, dy = y - iy, dz = z - iz;
      const l = Math.hypot(dx, dy, dz) || 1;
      dx /= l; dy /= l; dz /= l;
      pos.setXYZ(i, ix + dx * R, iy + dy * R, iz + dz * R);
      nrm.setXYZ(i, dx, dy, dz);
    }
  }
  const islandSpecs = [];
  {
    let st = 2468013;
    const rnd = () => ((st = (st * 1103515245 + 12345) % 2147483648) / 2147483648);
    const COUNT = 6;
    for (let i = 0; i < COUNT; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const far = rnd() < 0.35;
      const r = far ? 34 + rnd() * 26 : 14 + rnd() * 16;
      // No piece stands above or below another: footprints (with their ropes' spread) never overlap, z wrapping included
      const wrapDz = (a, b) => { const d = Math.abs(a - b) % 1120; return Math.min(d, 1120 - d); };
      const clear = (x, z) =>
        cylSpecs.every((c) => Math.abs(x - c.x) > c.r + r * 0.75 + 30 || wrapDz(z, c.z) > c.len * 0.5 + r * 0.75 + 30) &&
        islandSpecs.every((c) => Math.hypot(x - c.x, wrapDz(z, c.z)) > (c.r + r) * 0.75 + 30);
      let x = 0, z = 0;
      for (let tries = 0; tries < 200; tries++) {
        // First within its own slot, then anywhere along the loop, on either side
        const s2 = tries < 40 ? side : (rnd() < 0.5 ? -1 : 1);
        x = s2 * (45 + r + rnd() * (far ? 170 : 70));
        z = tries < 40 ? -((i + rnd()) / COUNT) * 1120 : -rnd() * 1120;
        if (clear(x, z)) break;
      }
      islandSpecs.push({ x, y: 30 + rnd() * (far ? 110 : 60), z, r, seed: rnd() * 10 });
    }
  }
  const islandMesh = new InstancedMesh(islandGeo, null, islandSpecs.length);
  islandMesh.frustumCulled = false;
  islandMesh.renderOrder = 2;
  {
    const aIsl = new Float32Array(islandSpecs.length * 4);
    const aIslB = new Float32Array(islandSpecs.length * 2);
    const d = new Object3D();
    islandSpecs.forEach((s, i) => {
      aIsl.set([s.x, s.y, s.z, s.r], i * 4);
      aIslB.set([s.seed, 1.0], i * 2);
      d.position.set(0, 0, 0); d.updateMatrix();
      islandMesh.setMatrixAt(i, d.matrix);
    });
    islandGeo.setAttribute("aIsl", new InstancedBufferAttribute(aIsl, 4));
    islandGeo.setAttribute("aIslB", new InstancedBufferAttribute(aIslB, 2));
  }
  const islandMat = new ShaderMaterial({
    transparent: true,
    depthWrite: true,
    uniforms: {
      uTime: cylMat.uniforms.uTime,
      uTravelZ: cylMat.uniforms.uTravelZ,
      uDeckY: skyMat.uniforms.uDeckY,
      uSkyZenith: cylMat.uniforms.uSkyZenith,
      uSkyHorizon: cylMat.uniforms.uSkyHorizon,
      uLimbCol: cylMat.uniforms.uLimbCol,
      uAuroraLow: cylMat.uniforms.uAuroraLow,
      uAuroraMid: cylMat.uniforms.uAuroraMid,
      uAuroraHigh: cylMat.uniforms.uAuroraHigh,
      uAuroraIntensity: cylMat.uniforms.uAuroraIntensity,
      uAuroraShift: cylMat.uniforms.uAuroraShift,
      uPortalPos: cylMat.uniforms.uPortalPos,
      uPortalOpen: cylMat.uniforms.uPortalOpen,
      uAccent: cylMat.uniforms.uAccent,
    },
    vertexShader: /* glsl */ `
      attribute vec4 aIsl;  // x, height above deck, z, radius
      attribute vec2 aIslB; // seed, height stretch
      uniform float uTime;
      uniform float uTravelZ;
      uniform float uDeckY;
      varying vec3 vNormal;
      varying vec3 vWorldPos;
      varying vec3 vObj;
      varying vec3 vLocal;
      varying vec3 vLocalN;
      varying float vDist;
      varying float vZ;
      flat varying float vSeed;
      ${FLOAT_POSE_GLSL}
      void main() {
        float z;
        mat3 R;
        vec3 C;
        cubePose(aIsl, vec4(aIslB, 0.0, 0.0), uTime, uTravelZ, uDeckY, R, C, z);
        vec3 wp = C + R * (position * aIsl.w);
        vec3 n = R * normal;
        vNormal = normalize(n);
        vWorldPos = wp;
        vObj = position * aIsl.w + aIslB.x * 17.0;
        vLocal = position;
        vLocalN = normal;
        vDist = length(wp - cameraPosition);
        vZ = z;
        vSeed = aIslB.x;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform vec3 uLimbCol;
      uniform vec3 uAuroraLow;
      uniform vec3 uAuroraMid;
      uniform vec3 uAuroraHigh;
      uniform float uAuroraIntensity;
      uniform float uAuroraShift;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      varying vec3 vNormal;
      varying vec3 vWorldPos;
      varying vec3 vObj;
      varying vec3 vLocal;
      varying vec3 vLocalN;
      varying float vDist;
      varying float vZ;
      flat varying float vSeed;
      uniform float uDeckY;
      ${NOISE_GLSL}
      ${PIECE_HAZE_GLSL}
      void main() {
        vec3 N0 = normalize(vNormal);
        float grit = fbm3(vObj * 0.35);
        float e = 0.4;
        float gx = fbm3((vObj + vec3(e, 0.0, 0.0)) * 0.35) - grit;
        float gy = fbm3((vObj + vec3(0.0, e, 0.0)) * 0.35) - grit;
        float gz = fbm3((vObj + vec3(0.0, 0.0, e)) * 0.35) - grit;
        vec3 N = normalize(N0 - (vec3(gx, gy, gz) / e) * 0.18);
        vec3 V = normalize(cameraPosition - vWorldPos);

        // Formwork pours on each face (coordinates across the face), with board-marked grain and tie-rod cones
        vec3 an = abs(vLocalN);
        bool side = an.y < 0.5;
        vec2 fuv = an.x > 0.5 ? vLocal.zy : (an.y > 0.5 ? vLocal.xz : vLocal.xy);
        vec2 pc = (fuv + 0.5) * vec2(3.0, 4.0);
        vec2 pid = floor(pc);
        vec2 pf = fract(pc);
        float seam = smoothstep(0.018, 0.004, min(pf.y, 1.0 - pf.y)) + smoothstep(0.012, 0.003, min(pf.x, 1.0 - pf.x)) * 0.6;
        vec2 tq = vec2(fract(pf.x * 2.0) - 0.5, pf.y - 0.5) * vec2(0.5, 1.0);
        float tieD = length(tq);
        float tie = smoothstep(0.03, 0.015, tieD);
        float tieRing = smoothstep(0.045, 0.03, tieD) - tie;
        float board = vnoise2(vec2(fuv.x * 3.0, fuv.y * 90.0 + vSeed)) * 0.5 + vnoise2(vec2(fuv.x * 9.0, fuv.y * 260.0)) * 0.5;
        float tone = (hash12(pid + vSeed * 7.0 + floor(vLocalN.xz * 3.0)) - 0.5) * 0.08;

        // Cement: mottled batches, aggregate speckle and small air pits
        float mott = fbm3(vObj * 0.06);
        float speck = vnoise3(vObj * 9.0);
        float pits = smoothstep(0.82, 0.9, vnoise3(vObj * 3.2 + 4.0)) * smoothstep(0.7, 0.85, vnoise3(vObj * 1.1));
        // Rain streaks running down the side faces, darker under the top edge
        float streaks = side ? fbm2(vec2(fuv.x * 22.0 + vSeed, vLocal.y * 1.5)) * smoothstep(-0.5, 0.45, vLocal.y) : 0.0;
        float drip = side ? smoothstep(0.35, 0.5, vLocal.y) * 0.25 : 0.0;
        // Lichen-dark weathering on the top face, chipped pale edges
        float lichen = !side && vLocalN.y > 0.0 ? smoothstep(0.45, 0.7, fbm3(vObj * 0.12 + 2.0)) : 0.0;
        vec3 ad = abs(vLocal);
        float edgeD = 0.5 - (ad.x + ad.y + ad.z - min(ad.x, min(ad.y, ad.z)) - max(ad.x, max(ad.y, ad.z)));
        float chip = smoothstep(0.035, 0.0, edgeD - 0.02 * vnoise3(vObj * 1.5));
        float crack = (1.0 - smoothstep(0.0, 0.02, abs(fbm3(vObj * 0.045 + 3.0) - 0.5))) * smoothstep(0.55, 0.78, fbm3(vObj * 0.025 + 9.0));

        vec3 rock = mix(vec3(0.4, 0.395, 0.38), vec3(0.58, 0.57, 0.55), smoothstep(0.3, 0.7, mott)) + tone;
        rock *= 0.92 + 0.1 * board + 0.08 * (speck - 0.5);
        rock *= 1.0 - streaks * 0.28 - drip;
        rock = mix(rock, vec3(0.2, 0.22, 0.2), lichen * 0.6);
        rock = mix(rock, vec3(0.66, 0.65, 0.62), chip * 0.5);
        // Panel detail fades with distance, so far cubes read as stone, not crates
        float detail = 1.0 - smoothstep(120.0, 380.0, vDist);
        rock *= (1.0 - seam * 0.45 * detail) * (1.0 - tie * 0.75 * detail) * (1.0 + tieRing * 0.12 * detail) * (1.0 - pits * 0.6) * (1.0 - crack * 0.75);

        float aurBand = 0.5 + 0.5 * sin(vWorldPos.x * 0.018 + (vWorldPos.z - uTravelZ) * 0.008 + uTime * 0.32 + uAuroraShift);
        vec3 auroraGI = mix(uAuroraLow, mix(uAuroraMid, uAuroraHigh, 0.42), aurBand) * (0.42 + 0.58 * uAuroraIntensity);
        float up = pow(clamp(N.y * 0.55 + 0.45, 0.0, 1.0), 1.3);
        float down = pow(clamp(-N.y * 0.65 + 0.35, 0.0, 1.0), 1.4);
        vec3 bounce = uSkyHorizon * 0.62 + mix(uAuroraLow, uAuroraMid, 0.45) * 0.3 * uAuroraIntensity + uLimbCol * 0.2;
        // Coloured light partly desaturated, plus a neutral fill, so the concrete stays grey under any palette
        auroraGI = mix(auroraGI, vec3(dot(auroraGI, vec3(0.3, 0.5, 0.2))), 0.45);
        bounce = mix(bounce, vec3(dot(bounce, vec3(0.3, 0.5, 0.2))), 0.45);
        vec3 col = rock * (auroraGI * 0.55 * up + bounce * 0.55 * down + (uLimbCol * 0.4 + uSkyHorizon * 0.4) * exp(-abs(N.y) * 2.4) * 0.3 + vec3(0.05));
        // Soft aurora sheen on faces turned up and away
        col += auroraGI * pow(1.0 - max(dot(N, V), 0.0), 5.0) * up * 0.1;
        col += mix(uLimbCol, auroraGI, 0.5) * pow(1.0 - max(dot(N, V), 0.0), 4.0) * 0.12;
        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pd = length(toP);
          col += rock * uAccent * 3.0 * max(dot(N, toP / max(pd, 0.001)), 0.0) / (1.0 + pd * pd * 0.0012) * uPortalOpen;
        }
        float farAlpha = smoothstep(-975.0, -760.0, vZ);
        if (farAlpha < 0.005) discard;
        float fog = pieceHazeAmount(vDist, vWorldPos.y, uDeckY);
        col = mix(col, pieceHazeColor(vWorldPos, uSkyHorizon, uSkyZenith, uLimbCol) + auroraGI * 0.06, fog);
        gl_FragColor = vec4(col, farAlpha);
      }
    `,
  });
  islandMesh.material = islandMat;
  scene.add(islandMesh);

  // Tether ropes: the floating concrete is held like balloons, ropes taut from its underside down into the clouds
  const ropeGeo = new CylinderGeometry(1, 1, 1, 6, 40, true);
  ropeGeo.translate(0, 0.5, 0);
  const makeRopes = (kind, attaches) => {
    const geo = ropeGeo.clone();
    const mesh = new InstancedMesh(geo, null, attaches.length);
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    const A = new Float32Array(attaches.length * 4);
    const B = new Float32Array(attaches.length * 4);
    const L = new Float32Array(attaches.length * 4);
    const d = new Object3D();
    attaches.forEach((r, i) => {
      A.set(r.a, i * 4); B.set(r.b, i * 4); L.set(r.l, i * 4);
      d.updateMatrix(); mesh.setMatrixAt(i, d.matrix);
    });
    geo.setAttribute("aObjA", new InstancedBufferAttribute(A, 4));
    geo.setAttribute("aObjB", new InstancedBufferAttribute(B, 4));
    geo.setAttribute("aAttach", new InstancedBufferAttribute(L, 4));
    mesh.material = new ShaderMaterial({
      transparent: true,
      // A far rope is mostly see-through: its depth would cut it out of the haze and cirrus drawn after it, leaving a
      // pale line where those layers are missing
      depthWrite: false,
      defines: { ROPE_CUBE: kind === "cube" ? 1 : 0 },
      uniforms: {
        uTime: cylMat.uniforms.uTime,
        uTravelZ: cylMat.uniforms.uTravelZ,
        uDeckY: skyMat.uniforms.uDeckY,
        uCloudDrift: skyMat.uniforms.uCloudDrift,
        uSkyZenith: cylMat.uniforms.uSkyZenith,
        uSkyHorizon: cylMat.uniforms.uSkyHorizon,
        uLimbCol: cylMat.uniforms.uLimbCol,
        uAuroraLow: cylMat.uniforms.uAuroraLow,
        uAuroraMid: cylMat.uniforms.uAuroraMid,
      },
      vertexShader: /* glsl */ `
        attribute vec4 aObjA;
        attribute vec4 aObjB;
        attribute vec4 aAttach; // attach point in the piece's unit space, w: splay seed
        uniform float uTime;
        uniform float uTravelZ;
        uniform float uDeckY;
        varying vec3 vWorldPos;
        varying vec3 vNormal;
        varying float vDist;
        varying float vZ;
        varying float vAlong;
        varying float vCover;
        varying float vFromTop;
        ${FLOAT_POSE_GLSL}
        void main() {
          float z;
          mat3 R;
          vec3 C;
          #if ROPE_CUBE
            cubePose(aObjA, aObjB, uTime, uTravelZ, uDeckY, R, C, z);
            vec3 top = C + R * (aAttach.xyz * aObjA.w);
          #else
            cylPose(aObjA, aObjB, uTime, uTravelZ, uDeckY, R, C, z);
            vec3 top = C + R * (aAttach.xyz * aObjB.xyz);
          #endif
          // All ropes of a piece gather toward one anchor deep below it, like a tethered balloon, swaying with the wind
          vec2 sway = vec2(sin(uTime * 0.2 + aObjA.w * 6.0), cos(uTime * 0.15 + aObjA.w * 4.0)) * 4.0;
          vec2 anchor = C.xz + sway + (top.xz - C.xz) * 0.15;
          vec3 bottom = vec3(anchor.x, uDeckY - 45.0, anchor.y);
          float t = position.y;
          vec3 axis = top - bottom;
          // Nearly taut: a slight bow in the middle
          vec3 bow = vec3(sway.x, 0.0, sway.y) * 0.4 * sin(3.14159 * t);
          vec3 c = mix(bottom, top, t) + bow;
          vec3 T = normalize(axis);
          vec3 X = normalize(cross(T, vec3(0.0, 0.0, 1.0)));
          vec3 Y = cross(T, X);
          // At least ~a pixel wide (fading instead), so far ropes don't shimmer
          float camD = length(c - cameraPosition);
          float radius = max(0.28, camD * 0.0011);
          vCover = 0.28 / radius;
          vFromTop = (1.0 - t) * length(axis);
          vec3 n = normalize(X * position.x + Y * position.z);
          vec3 wp = c + n * radius;
          vWorldPos = wp;
          vNormal = n;
          vDist = length(wp - cameraPosition);
          vZ = z;
          vAlong = t * length(axis);
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uTravelZ;
        uniform float uDeckY;
        uniform float uCloudDrift;
        uniform vec3 uSkyZenith;
        uniform vec3 uSkyHorizon;
        uniform vec3 uLimbCol;
        uniform vec3 uAuroraLow;
        uniform vec3 uAuroraMid;
        varying vec3 vWorldPos;
        varying vec3 vNormal;
        varying float vDist;
        varying float vZ;
        varying float vAlong;
        varying float vCover;
        varying float vFromTop;
        ${NOISE_GLSL}
        ${PIECE_HAZE_GLSL}
        void main() {
          vec3 N = normalize(vNormal);
          // Twisted hemp: a dark rope with a faint spiral lay
          float lay = 0.85 + 0.15 * sin(vAlong * 3.0 + atan(N.z, N.x) * 3.0);
          vec3 albedo = vec3(0.16, 0.13, 0.1) * lay;
          vec3 aur = mix(uAuroraLow, uAuroraMid, 0.4);
          vec3 V = normalize(cameraPosition - vWorldPos);
          // In the piece's shadow right under it
          float under = mix(0.35, 1.0, smoothstep(0.0, 25.0, vFromTop));
          vec3 col = albedo * (aur * 0.35 * clamp(N.y * 0.5 + 0.5, 0.0, 1.0) + (uSkyHorizon * 0.6 + uLimbCol * 0.2) * 0.5) * under;
          // Sky and aurora light wrap around the rope's edges
          col += (aur * 0.25 + uLimbCol * 0.2 + uSkyHorizon * 0.3) * pow(1.0 - abs(dot(N, V)), 3.0) * 0.2 * under;
          float farAlpha = smoothstep(-975.0, -760.0, vZ);
          // A thin rope fades into whatever is behind it rather than turning into a pale line of haze colour
          float fog = pieceHazeAmount(vDist, vWorldPos.y, uDeckY);
          vec3 fogCol = pieceHazeColor(vWorldPos, uSkyHorizon, uSkyZenith, uLimbCol);
          col = mix(col, fogCol, fog * 0.3);
          // Into the clouds: fades with the billows, like the bases of anything sunk in them
          float billow = fbm2(vec2(vWorldPos.x - uCloudDrift, vWorldPos.z - uTravelZ) * 0.02 + vec2(uTime * 0.02, 0.0));
          float top = uDeckY + 4.0 + billow * 10.0;
          float mist = 1.0 - smoothstep(top - 10.0, top + 14.0, vWorldPos.y);
          col = mix(col, uSkyZenith * 0.5 + uSkyHorizon * 0.3, mist * 0.5);
          float a = farAlpha * smoothstep(top - 16.0, top - 2.0, vWorldPos.y) * clamp(vCover, 0.0, 1.0) * (1.0 - fog * 0.85);
          if (a < 0.005) discard;
          gl_FragColor = vec4(col, a);
        }
      `,
    });
    scene.add(mesh);
    return mesh;
  };
  const cubeRopeRecs = [];
  islandSpecs.forEach((sp) => {
    const a = [sp.x, sp.y, sp.z, sp.r];
    const b = [sp.seed, 1.0, 0, 0];
    for (const [cx, cz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      cubeRopeRecs.push({ a, b, l: [cx * 0.47, -0.5, cz * 0.47, (sp.seed * (cx + 2) * (cz + 3)) % 1] });
    }
  });
  const cylRopeRecs = [];
  cylSpecs.forEach((sp, i) => {
    const a = [aCylPos[i * 4], aCylPos[i * 4 + 1], aCylPos[i * 4 + 2], aCylPos[i * 4 + 3]];
    const b = [aCylScale[i * 4], aCylScale[i * 4 + 1], aCylScale[i * 4 + 2], aCylScale[i * 4 + 3]];
    for (const along of [-0.32, 0.32]) {
      for (const side of [-0.55, 0.55]) {
        cylRopeRecs.push({ a, b, l: [side, -0.84, along, (sp.seed * (along + 2) * (side + 3)) % 1] });
      }
    }
  });
  const cubeRopes = makeRopes("cube", cubeRopeRecs);
  const cylRopes = makeRopes("cyl", cylRopeRecs);

  // 2. Drifting High-Altitude Translucent Cirrus & Noctilucent Ice-Cloud Shelves catching the Aurora Glow
  const cirrusCount = 150;
  const cirrusGeo = new PlaneGeometry(1, 1);
  const cirrusMesh = new InstancedMesh(cirrusGeo, null, cirrusCount);
  cirrusMesh.frustumCulled = false;
  cirrusMesh.renderOrder = 3;

  const cData = new Float32Array(cirrusCount * 4); // x, y, z, size
  const cMeta = new Float32Array(cirrusCount * 3); // aspect, seed, tilt
  const dummy = new Object3D();

  for (let i = 0; i < cirrusCount; i++) {
    const isLowShelf = (i % 3 !== 0);
    const side = (i % 2 === 0 ? 1 : -1);
    const x = isLowShelf ? (Math.random() - 0.5) * 140.0 : side * (26.0 + Math.random() * 88.0);
    // Keep all drifting cirrus shelves cleanly below the floating concrete cylinders so no quad plane slices through them!
    const y = isLowShelf ? (-15.5 + Math.random() * 7.5) : (-11.0 + Math.random() * 6.0);
    const z = -460 + (i / cirrusCount) * 490 + (Math.random() - 0.5) * 24.0;
    const sz = isLowShelf ? (28.0 + Math.random() * 42.0) : (22.0 + Math.random() * 34.0);
    cData[i * 4] = x; cData[i * 4 + 1] = y; cData[i * 4 + 2] = z; cData[i * 4 + 3] = sz;
    cMeta[i * 3] = 2.4 + Math.random() * 1.8; // sleek ultra-wide wind-sheared cirrus shelf aspect!
    cMeta[i * 3 + 1] = Math.random() * 100.0;
    cMeta[i * 3 + 2] = (Math.random() - 0.5) * 0.14;
    dummy.position.set(0, 0, 0); dummy.updateMatrix();
    cirrusMesh.setMatrixAt(i, dummy.matrix);
  }
  cirrusGeo.setAttribute("aCData", new InstancedBufferAttribute(cData, 4));
  cirrusGeo.setAttribute("aCMeta", new InstancedBufferAttribute(cMeta, 3));

  const cirrusMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: NormalBlending,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uSkyHorizon: { value: new Color(0.04, 0.14, 0.24) },
      uLimbCol: { value: new Color(0.18, 0.62, 0.85) },
      uAuroraLow: { value: new Color(0.12, 1.35, 0.62) },
      uAuroraMid: { value: new Color(0.14, 0.88, 1.15) },
      uAuroraHigh: { value: new Color(0.78, 0.18, 0.65) },
      uCirrusDensity: { value: 0.85 },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aCData;
      attribute vec3 aCMeta;
      uniform float uTime;
      uniform float uTravelZ;
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying float vSeed;
      varying float vFade;

      void main() {
        vUv = uv;
        vSeed = aCMeta.y;
        float z = mod(aCData.z + uTravelZ * 0.88 + 460.0, 490.0) - 460.0;
        float x = aCData.x + sin(uTime * 0.06 + aCMeta.y) * 8.0;
        vec3 center = vec3(x, aCData.y, z);

        float dist = length(center - cameraPosition);
        vFade = smoothstep(-460.0, -330.0, z) * smoothstep(14.0, 46.0, dist);

        float c = cos(aCMeta.z), s = sin(aCMeta.z);
        vec2 rp = mat2(c, -s, s, c) * vec2(position.x * aCData.w * aCMeta.x, position.y * aCData.w * 0.34);
        vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
        vec3 wp = center + camRight * rp.x + vec3(0.0, rp.y, 0.0);
        vWorldPos = wp;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uSkyHorizon;
      uniform vec3 uLimbCol;
      uniform vec3 uAuroraLow;
      uniform vec3 uAuroraMid;
      uniform vec3 uAuroraHigh;
      uniform float uCirrusDensity;
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying float vSeed;
      varying float vFade;
      ${NOISE_GLSL}

      void main() {
        if (vFade < 0.005) discard;
        vec2 p = vUv * 2.0 - 1.0;
        float r2 = dot(p, p);
        if (r2 > 1.0) discard;

        // Wind-combed feathery cirrus filaments
        vec2 np = p * vec2(1.4, 2.8) + vec2(vSeed * 0.31 + uTime * 0.03, vSeed * 0.17);
        float n1 = fbm2(np);
        float n2 = fbm2(np * vec2(2.6, 1.8) + vec2(n1 * 1.6, -n1 * 0.7));
        float wisp = smoothstep(0.32, 0.86, n1 * 0.52 + n2 * 0.48) * smoothstep(1.0, 0.14, r2);
        float alpha = clamp(wisp * vFade * uCirrusDensity * 0.2, 0.0, 0.26);
        if (alpha < 0.004) discard;

        // Cirrus shelves softly catch overhead aurora green/cyan/violet light on their upper ridges
        float aurMix = 0.5 + 0.5 * sin(vSeed * 0.4 + uTime * 0.3);
        vec3 aurGlow = mix(uAuroraLow, mix(uAuroraMid, uAuroraHigh, 0.4), aurMix);
        vec3 baseCol = uSkyHorizon * 0.45 + uLimbCol * 0.08;
        vec3 topCol = baseCol + aurGlow * 0.3 + uLimbCol * 0.08;
        vec3 col = mix(baseCol, topCol, clamp(vUv.y * 0.8 + (n2 - 0.35) * 0.5, 0.0, 1.0));
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
  cirrusMesh.material = cirrusMat;
  scene.add(cirrusMesh);

  // 3. Delicate High-Altitude Stratosphere Ice-Crystal Glints
  const sparks = createStreakField({
    count: 45,
    rMin: 3.5,
    rMax: 30,
    yOffset: 0.5,
    yScale: 0.6,
    baseLength: 1.8,
    baseWidth: 0.05,
    goldRatio: 0.55,
    speedScale: 1.15,
  });
  sparks.mesh.renderOrder = 4;
  scene.add(sparks.mesh);


  return {
    name: "clouds",
    skyMesh: sky,
    label: "Clouds",
    scene,
    applyVariation({ palette, dist, seed }) {
      const rnd = seed != null;
      const skyZenith = dist.skyZenith ? new Color(...dist.skyZenith) : palette.bg.clone();
      const skyHorizon = dist.skyHorizon ? new Color(...dist.skyHorizon) : palette.primary.clone().multiplyScalar(0.5);
      const limbCol = dist.limbCol ? new Color(...dist.limbCol) : palette.secondary.clone();
      const auroraLow = dist.auroraLow ? new Color(...dist.auroraLow) : new Color(0.12, 1.35, 0.62);
      const auroraMid = dist.auroraMid ? new Color(...dist.auroraMid) : palette.secondary.clone();
      const auroraHigh = dist.auroraHigh ? new Color(...dist.auroraHigh) : palette.accent.clone();
      const auroraScale = (dist.auroraScale ?? 1.0) * (rnd ? 0.78 + Math.random() * 0.48 : 1.0);
      const auroraIntensity = (dist.auroraIntensity ?? 1.25) * (rnd ? 0.80 + Math.random() * 0.44 : 1.0);
      const auroraShift = (dist.auroraShift ?? 0.0) + (rnd ? Math.random() * 24.0 : 0.0);
      const deckY = (dist.deckY ?? -12.0) + (rnd ? (Math.random() - 0.5) * 4.5 : 0.0);

      skyMat.uniforms.uAccent.value.copy(palette.accent);
      skyMat.uniforms.uSkyZenith.value.copy(skyZenith);
      skyMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      skyMat.uniforms.uLimbCol.value.copy(limbCol);
      skyMat.uniforms.uAuroraLow.value.copy(auroraLow);
      skyMat.uniforms.uAuroraMid.value.copy(auroraMid);
      skyMat.uniforms.uAuroraHigh.value.copy(auroraHigh);
      skyMat.uniforms.uAuroraScale.value = auroraScale;
      skyMat.uniforms.uAuroraIntensity.value = auroraIntensity;
      skyMat.uniforms.uAuroraShift.value = auroraShift;
      skyMat.uniforms.uDeckY.value = deckY;
      skyMat.uniforms.uSunLimb.value = dist.sunLimb ?? 0.0;
      cloudWind = (Math.random() < 0.5 ? -1 : 1) * (1.5 + Math.random() * 5);
      // Components combine per variation: floating cylinders, floating islands, or both
      let showCyl = rnd ? Math.random() < 0.55 : (dist.cylinders ?? true);
      let showIsl = rnd ? Math.random() < 0.55 : (dist.islands ?? false);
      if (!showCyl && !showIsl) { if (Math.random() < 0.5) showCyl = true; else showIsl = true; }
      cylMesh.visible = showCyl;
      islandMesh.visible = showIsl;
      cylRopes.visible = showCyl;
      cubeRopes.visible = showIsl;

      auroraMat.uniforms.uAuroraLow.value.copy(auroraLow);
      auroraMat.uniforms.uAuroraMid.value.copy(auroraMid);
      auroraMat.uniforms.uAuroraHigh.value.copy(auroraHigh);
      auroraMat.uniforms.uAuroraIntensity.value = auroraIntensity;
      auroraMat.uniforms.uAuroraShift.value = auroraShift;

      cylMat.uniforms.uAccent.value.copy(palette.accent);
      cylMat.uniforms.uSkyZenith.value.copy(skyZenith);
      cylMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      cylMat.uniforms.uLimbCol.value.copy(limbCol);
      cylMat.uniforms.uAuroraLow.value.copy(auroraLow);
      cylMat.uniforms.uAuroraMid.value.copy(auroraMid);
      cylMat.uniforms.uAuroraHigh.value.copy(auroraHigh);
      cylMat.uniforms.uAuroraIntensity.value = auroraIntensity;
      cylMat.uniforms.uAuroraShift.value = auroraShift;

      cirrusMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      cirrusMat.uniforms.uLimbCol.value.copy(limbCol);
      cirrusMat.uniforms.uAuroraLow.value.copy(auroraLow);
      cirrusMat.uniforms.uAuroraMid.value.copy(auroraMid);
      cirrusMat.uniforms.uAuroraHigh.value.copy(auroraHigh);
      cirrusMat.uniforms.uCirrusDensity.value = (dist.cirrusDensity ?? 0.85) * (rnd ? 0.65 + Math.random() * 0.72 : 1.0);

      sparks.material.uniforms.uWarmColor.value.copy(auroraLow).multiplyScalar(0.75);
      sparks.material.uniforms.uCoolColor.value.copy(auroraMid).multiplyScalar(0.75);
    },
    update(ctx) {
      sky.position.copy(ctx.camPos);
      skyMat.uniforms.uTime.value = ctx.time;
      skyMat.uniforms.uTravelZ.value = ctx.travelZ;
      skyMat.uniforms.uCloudDrift.value += cloudWind * (ctx.dt || 0);
      skyMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      skyMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      auroraMat.uniforms.uTime.value = ctx.time;
      auroraMat.uniforms.uTravelZ.value = ctx.travelZ;

      cylMat.uniforms.uTime.value = ctx.time;
      cylMat.uniforms.uTravelZ.value = ctx.travelZ;
      cylMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      cylMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      cirrusMat.uniforms.uTime.value = ctx.time;
      cirrusMat.uniforms.uTravelZ.value = ctx.travelZ;

      sparks.material.uniforms.uTime.value = ctx.time;
      sparks.material.uniforms.uTravelZ.value = ctx.travelZ;
      sparks.material.uniforms.uBoost.value = ctx.boost;
      sparks.material.uniforms.uPortalPos.value.copy(ctx.portalPos);
      sparks.material.uniforms.uPortalOpen.value = ctx.portalOpen;
    },
  };
}

// ---------------------------------------------------------------------------
// WORLD 4: ORTHOGONAL MEGASTRUCTURE BLOCKS (4 Clean Brutalist Layouts, PBR Panel Maps & Volumetric Shafts)
// ---------------------------------------------------------------------------
function createBlocksWorld() {
  const scene = new Scene();

  // Procedural seamless 256x256 architectural brutalist concrete & machined-metal panel normal/detail maps
  function createArchPanelMaps(size = 256) {
    const hBuf = new Float32Array(size * size);
    const aoBuf = new Float32Array(size * size);
    const roughBuf = new Float32Array(size * size);
    function phash(ix, iy, p, seed) {
      const x = ((ix % p) + p) % p;
      const y = ((iy % p) + p) % p;
      const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
      return n - Math.floor(n);
    }
    function tnoise(u, v, p, seed) {
      const fx = u * p, fy = v * p;
      const ix = Math.floor(fx), iy = Math.floor(fy);
      const tx = fx - ix, ty = fy - iy;
      const ux = tx * tx * (3 - 2 * tx), uy = ty * ty * (3 - 2 * ty);
      const a = phash(ix, iy, p, seed), b = phash(ix + 1, iy, p, seed);
      const c = phash(ix, iy + 1, p, seed), d = phash(ix + 1, iy + 1, p, seed);
      return (a + (b - a) * ux) + ((c + (d - c) * ux) - (a + (b - a) * ux)) * uy;
    }

    const panelsX = 4, panelsY = 4;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      const py = v * panelsY;
      const iy = Math.floor(py), fy = py - iy;
      for (let x = 0; x < size; x++) {
        const u = x / size;
        const px = u * panelsX;
        const ix = Math.floor(px), fx = px - ix;

        // Clean recessed panel groove border + subtle per-panel height/tone offset
        const edgeX = Math.min(fx, 1.0 - fx);
        const edgeY = Math.min(fy, 1.0 - fy);
        const edge = Math.min(edgeX, edgeY);
        const groove = edge < 0.045 ? (1.0 - edge / 0.045) : 0.0;
        const panelVal = phash(ix, iy, panelsX, 5.2);

        // Subtle recessed architectural tie-rod / fastener holes at panel corners
        const dHole = Math.min(
          Math.hypot(fx - 0.18, fy - 0.5),
          Math.hypot(fx - 0.82, fy - 0.5)
        );
        const hole = 0.0 * dHole;

        // Fine brushed micro-grain + porous concrete aggregate
        const grain = tnoise(u, v, 24, 1.7) * 0.45 + tnoise(u, v, 64, 8.3) * 0.35 + tnoise(u * 0.5, v * 4.0, 32, 13.1) * 0.20;
        const h = 0.65 + (panelVal - 0.5) * 0.08 + (grain - 0.5) * 0.14 - groove * 0.42 - hole * 0.35;
        const ao = Math.max(0.15, 1.0 - groove * 0.68 - hole * 0.62);
        const rough = Math.max(0.15, Math.min(0.95, 0.42 + (panelVal - 0.5) * 0.22 + (grain - 0.5) * 0.25));

        const idx = y * size + x;
        hBuf[idx] = h;
        aoBuf[idx] = ao;
        roughBuf[idx] = rough;
      }
    }

    const normData = new Uint8Array(size * size * 4);
    const detData = new Uint8Array(size * size * 4);
    const str = 5.2;
    for (let y = 0; y < size; y++) {
      const ym = (y - 1 + size) % size, yp = (y + 1) % size;
      for (let x = 0; x < size; x++) {
        const xm = (x - 1 + size) % size, xp = (x + 1) % size;
        const dx = (hBuf[y * size + xm] - hBuf[y * size + xp]) * str;
        const dy = (hBuf[ym * size + x] - hBuf[yp * size + x]) * str;
        const invL = 1.0 / Math.hypot(dx, dy, 1.0);
        const i4 = (y * size + x) * 4;
        normData[i4]     = Math.round((dx * invL * 0.5 + 0.5) * 255);
        normData[i4 + 1] = Math.round((dy * invL * 0.5 + 0.5) * 255);
        normData[i4 + 2] = Math.round((invL * 0.5 + 0.5) * 255);
        normData[i4 + 3] = 255;

        const idx = y * size + x;
        detData[i4]     = Math.round(Math.max(0, Math.min(1, hBuf[idx])) * 255);
        detData[i4 + 1] = Math.round(aoBuf[idx] * 255);
        detData[i4 + 2] = Math.round(roughBuf[idx] * 255);
        detData[i4 + 3] = 255;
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
  const archMaps = createArchPanelMaps(256);

  // 1. Volumetric Architectural Void Sky with Radial God-Ray Light Shafts & Atmospheric Haze
  const skyGeo = new SphereGeometry(650, 40, 28);
  const skyMat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -90) },
      uPortalOpen: { value: 0 },
      uSkyTop: { value: new Color(0.06, 0.08, 0.12) },
      uSkyBot: { value: new Color(0.03, 0.04, 0.07) },
      uCoreCol: { value: new Color(1.65, 1.52, 1.38) },
      uFogCol: { value: new Color(0.16, 0.19, 0.24) },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uSkyTop;
      uniform vec3 uSkyBot;
      uniform vec3 uCoreCol;
      uniform vec3 uFogCol;
      uniform vec3 uAccent;
      varying vec3 vDir;
      ${NOISE_GLSL}

      void main() {
        vec3 d = normalize(vDir);
        vec3 col = mix(uSkyBot, uSkyTop, clamp(d.y * 0.5 + 0.5, 0.0, 1.0));

        // Vanishing-point architectural light core + radial volumetric god-ray shafts
        vec3 coreDir = normalize(vec3(0.0, 0.03, -1.0));
        float align = max(dot(d, coreDir), 0.0);
        float ang = atan(d.y, d.x);
        float rays1 = fbm2(vec2(ang * 3.5 + uTime * 0.04, align * 2.0 - uTime * 0.08));
        float rays2 = vnoise2(vec2(ang * 11.0 - uTime * 0.06, align * 1.4));
        float shafts = smoothstep(0.25, 0.88, rays1 * 0.62 + rays2 * 0.38);

        // Soft misty atmospheric depth glow + crisp radiant central vanishing light
        col *= 0.5;
        col = mix(col, uFogCol * 0.6, pow(align, 7.0) * 0.7);
        col += uCoreCol * (0.12 * pow(align, 14.0) * (0.4 + 0.9 * shafts) + 0.3 * pow(align, 24.0) + 0.45 * pow(align, 60.0) + 0.3 * pow(align, 220.0));

        if (uPortalOpen > 0.005) {
          float pAlign = max(dot(d, normalize(uPortalPos)), 0.0);
          col += uAccent * 0.75 * pow(pAlign, 12.0) * uPortalOpen;
          col += (uAccent + vec3(0.55)) * pow(pAlign, 68.0) * 1.35 * uPortalOpen;
        }
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const sky = new Mesh(skyGeo, skyMat);
  sky.renderOrder = 0;
  scene.add(sky);

  // 2. Precision Orthogonal Brutalist Megastructure Blocks (strictly parallel/horizontal/vertical — zero chaotic tumbling!)
  let slotBase = 0.1;
  let shaftStrength = 1;
  let glowScale = 1;
  const blockCount = 560;
  const blockGeo = new BoxGeometry(1, 1, 1);
  const blockMesh = new InstancedMesh(blockGeo, null, blockCount);
  blockMesh.frustumCulled = false;
  blockMesh.renderOrder = 1;

  const bPos = new Float32Array(blockCount * 4);   // x, y, z, matSeed
  const bScale = new Float32Array(blockCount * 4); // sx, sy, sz, phase
  const dummy = new Object3D();

  for (let i = 0; i < blockCount; i++) {
    const angle = Math.random() * Math.PI * 2;
    const layer = Math.pow(Math.random(), 0.76);
    const radius = 11.0 + layer * 52.0;
    const x = Math.cos(angle) * radius;
    const y = Math.sin(angle) * radius * 0.86;
    const z = -450 + Math.random() * 476;

    bPos[i * 4] = x;
    bPos[i * 4 + 1] = y;
    bPos[i * 4 + 2] = z;
    bPos[i * 4 + 3] = Math.random();

    // Mostly large clean volumes, with ~6% colossal hero slabs
    const hero = Math.random() < 0.06 ? 2.6 : 1.0;
    const sx = (1.6 + Math.random() * 4.6) * hero;
    const sy = (1.4 + Math.random() * 4.2) * hero;
    const sz = (5.0 + Math.pow(Math.random(), 1.35) * 24.0) * (hero > 1.0 ? 1.6 : 1.0);
    bScale[i * 4] = sx;
    bScale[i * 4 + 1] = sy;
    bScale[i * 4 + 2] = sz;
    bScale[i * 4 + 3] = Math.random() * 6.2831;

    dummy.position.set(0, 0, 0);
    dummy.updateMatrix();
    blockMesh.setMatrixAt(i, dummy.matrix);
  }
  blockGeo.setAttribute("aBlockPos", new InstancedBufferAttribute(bPos, 4));
  blockGeo.setAttribute("aBlockScale", new InstancedBufferAttribute(bScale, 4));

  const blockMat = new ShaderMaterial({
    transparent: true,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -90) },
      uPortalOpen: { value: 0 },
      uSkyTop: { value: new Color(0.06, 0.08, 0.12) },
      uSkyBot: { value: new Color(0.03, 0.04, 0.07) },
      uCoreCol: { value: new Color(1.65, 1.52, 1.38) },
      uFogCol: { value: new Color(0.16, 0.19, 0.24) },
      uBlockDark: { value: new Color(0.10, 0.11, 0.125) },
      uBlockLight: { value: new Color(0.34, 0.35, 0.36) },
      uEmCol: { value: new Color(1.85, 1.05, 0.38) },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uMetalMix: { value: 0.35 },
      uSlotDensity: { value: 0.1 },
      uMode: { value: 0 },
      uCorridorRadius: { value: 1.0 },
      uStretchZ: { value: 1.15 },
      uFlightCam: { value: new Vector3() },
      uCoreShadow: { value: null },
      uCoreLightVP: { value: new Matrix4() },
      uPanelNormal: { value: archMaps.normalMap },
      uPanelDetail: { value: archMaps.detailMap },
      ...portalClipUniforms,
    },
    vertexShader: /* glsl */ `
      ${PORTAL_CLIP_GLSL}
      attribute vec4 aBlockPos;
      attribute vec4 aBlockScale;
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform int uMode;
      uniform float uCorridorRadius;
      uniform float uStretchZ;
      uniform vec3 uFlightCam;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vHalfDim;
      varying vec3 vNormal;
      varying float vSeed;
      varying float vCorridorAO;
      varying float vZ;

      void main() {
        float z = mod(aBlockPos.z + uTravelZ * 1.12 + 450.0, 476.0) - 450.0;
        vec2 xy = aBlockPos.xy * uCorridorRadius;
        vec3 sc = vec3(aBlockScale.x, aBlockScale.y, aBlockScale.z * uStretchZ);

        if (uMode == 1) {
          // Mode 1: Obsidian Canyon — monumental vertical monolith slabs flanking left & right
          float side = xy.x >= 0.0 ? 1.0 : -1.0;
          xy.x = side * (10.5 + abs(xy.x) * 0.90);
          xy.y *= 1.38;
          sc = vec3(sc.x * 1.1, sc.z * 1.35, sc.y * 1.65);
        } else if (uMode == 2) {
          // Mode 2: Orthogonal Vault — crisp 3-axis horizontal + vertical + axial tesseract lattice (ZERO spin/tilt!)
          xy = floor(xy / 8.0 + 0.5) * 8.0;
          if (length(xy) < 9.5) xy = normalize(xy + vec2(0.01)) * 10.5;
          if (aBlockPos.w < 0.35) {
            sc = vec3(sc.z * 0.95, 2.2, 2.4); // Horizontal structural lintel
          } else if (aBlockPos.w < 0.70) {
            sc = vec3(2.4, sc.z * 1.05, 1.9); // Vertical structural column
          } else {
            sc = vec3(2.6, 2.6, sc.z * 1.25); // Axial longitudinal beam
          }
        } else if (uMode == 3) {
          // Mode 3: Horizontal Strata — sweeping wide horizontal cantilever slabs stacked cleanly above/below/flanking
          xy.x *= 1.18;
          xy.y = floor(xy.y / 4.2 + 0.5) * 4.2;
          sc = vec3(sc.z * 1.25, 0.75 + aBlockScale.y * 0.42, sc.x * 2.4 + 2.2);
        }

        // No two blocks share a face plane (z-fighting): every block gets its own few-percent size and a small offset
        vec3 jit = fract(aBlockPos.w * vec3(57.31, 91.17, 23.73));
        sc *= 1.0 + 0.03 + jit * 0.06;
        xy += (jit.xy - 0.5) * 0.5;

        // Subtle calm architectural breathing (strictly orthogonal along radial/axis)
        float breathe = sin(uTime * 0.75 + aBlockScale.w + z * 0.025) * 0.28;
        vec2 radialDir = normalize(xy + vec2(0.001));
        xy += radialDir * breathe;

        // Enforce a guaranteed clear central flight corridor around camera & portal axis
        float tLine = clamp(-z / max(-uPortalPos.z, 35.0), 0.0, 1.0);
        vec2 corridor = mix(uFlightCam.xy, uPortalPos.xy, tLine);
        vec2 rel = xy - corridor;
        float distXY = length(rel);
        float halfExtent = max(sc.x, sc.y) * 0.56;
        float safeR = 9.2 + halfExtent + smoothstep(-28.0, 4.0, z) * 3.0;
        if (distXY < safeR) {
          vec2 outDir = distXY > 0.001 ? (rel / distXY) : normalize(aBlockPos.xy + vec2(0.01, 0.02));
          xy = corridor + outDir * safeR;
        }

        vec3 center = vec3(xy, z);
        float clipVis = portalClipVis(center, length(sc) * 0.5, 1.12, uPortalOpen);
        vec3 localP = position * sc;
        vec3 worldPos = center + localP * clipVis;

        vWorldPos = worldPos;
        vObjPos = localP;
        vHalfDim = max(sc * 0.5, vec3(0.05));
        vNormal = normalize(normal);
        vSeed = aBlockPos.w;
        // Blocks deeper inside the outer megastructure walls receive deeper ambient occlusion than inner-corridor blocks
        vCorridorAO = smoothstep(38.0, 10.5, length(xy - corridor));
        vZ = z;
        gl_Position = clipVis <= 0.0 ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uSkyTop;
      uniform vec3 uSkyBot;
      uniform vec3 uCoreCol;
      uniform vec3 uFogCol;
      uniform vec3 uBlockDark;
      uniform vec3 uBlockLight;
      uniform vec3 uEmCol;
      uniform vec3 uAccent;
      uniform float uMetalMix;
      uniform float uSlotDensity;
      uniform sampler2D uPanelNormal;
      uniform sampler2D uCoreShadow;
      uniform mat4 uCoreLightVP;
      // Depth comparison interpolated between the 4 nearest texels, so the filtered shadow has no texel steps
      float coreShadowBilinear(vec2 uv, float d) {
        vec2 t = uv * 1024.0 - 0.5;
        vec2 f = fract(t);
        vec2 b = (floor(t) + 0.5) / 1024.0;
        float s00 = step(d, texture2D(uCoreShadow, b).r);
        float s10 = step(d, texture2D(uCoreShadow, b + vec2(1.0 / 1024.0, 0.0)).r);
        float s01 = step(d, texture2D(uCoreShadow, b + vec2(0.0, 1.0 / 1024.0)).r);
        float s11 = step(d, texture2D(uCoreShadow, b + vec2(1.0 / 1024.0)).r);
        return mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
      }
      uniform sampler2D uPanelDetail;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vHalfDim;
      varying vec3 vNormal;
      varying float vSeed;
      varying float vCorridorAO;
      varying float vZ;
      ${NOISE_GLSL}

      void main() {
        float farAlpha = smoothstep(-448.0, -345.0, vZ);
        if (farAlpha < 0.005) discard;
        vec3 baseN = normalize(vNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);

        // Object-locked physical-scale UVs per orthogonal box face (ZERO UV stretching on long beams!)
        vec2 faceUv;
        vec3 tang, bitang;
        vec2 faceEdgeDist;
        vec2 faceHalf;
        if (abs(baseN.x) > 0.5) {
          faceUv = vObjPos.zy;
          tang = vec3(0.0, 0.0, 1.0);
          bitang = vec3(0.0, 1.0, 0.0);
          faceEdgeDist = vHalfDim.zy - abs(vObjPos.zy);
          faceHalf = vHalfDim.zy;
        } else if (abs(baseN.y) > 0.5) {
          faceUv = vObjPos.xz;
          tang = vec3(1.0, 0.0, 0.0);
          bitang = vec3(0.0, 0.0, 1.0);
          faceEdgeDist = vHalfDim.xz - abs(vObjPos.xz);
          faceHalf = vHalfDim.xz;
        } else {
          faceUv = vObjPos.xy;
          tang = vec3(1.0, 0.0, 0.0);
          bitang = vec3(0.0, 1.0, 0.0);
          faceEdgeDist = vHalfDim.xy - abs(vObjPos.xy);
          faceHalf = vHalfDim.xy;
        }

        // Hardware-mipmapped architectural concrete/metal panel normal & detail maps
        // A whole number of ~5-unit panels per face, starting at its corner, so every groove lines up with the edges
        // (the map holds 4 x 4 panels per tile; the seed shifts by whole panels to vary their tones)
        // Per block: ~30% smooth monoliths, the rest with ~5 or ~10 unit panels
        float pStyle = fract(vSeed * 23.3);
        float panelSize = pStyle < 0.65 ? 5.0 : 10.0;
        float panelled = step(0.3, fract(vSeed * 41.9));
        vec2 panelCount = max(floor(faceHalf * 2.0 / panelSize + 0.5), vec2(1.0));
        vec2 pUv = (faceUv + faceHalf) / (faceHalf * 2.0) * panelCount / 4.0 + floor(vec2(vSeed * 37.0, vSeed * 71.0)) / 4.0;
        vec3 mapN = texture2D(uPanelNormal, pUv).xyz * 2.0 - 1.0;
        vec4 det = texture2D(uPanelDetail, pUv);
        mapN = mix(vec3(0.0, 0.0, 1.0), mapN, panelled);
        float panelH = mix(0.65, det.r, panelled);
        float panelAO = mix(1.0, det.g, panelled);
        float panelRough = mix(0.45, det.b, panelled);

        // Analytic physical chamfer/bevel rounding along all 90-degree edges so every corner catches crisp rim-light!
        float edgeMin = min(faceEdgeDist.x, faceEdgeDist.y);
        float edgeWear = 1.0 - smoothstep(0.0, 0.14, edgeMin);
        vec3 edgeTilt = vec3(0.0);
        if (faceEdgeDist.x < 0.16) edgeTilt += tang * sign(dot(vObjPos, tang)) * (1.0 - faceEdgeDist.x / 0.16) * 0.42;
        if (faceEdgeDist.y < 0.16) edgeTilt += bitang * sign(dot(vObjPos, bitang)) * (1.0 - faceEdgeDist.y / 0.16) * 0.42;

        vec3 N = normalize(baseN + (tang * mapN.x + bitang * mapN.y) * 0.12 + edgeTilt * 0.6);

        // Per-block material mix: matte brutalist cast concrete vs anodized brushed gunmetal/titanium
        float isMetal = smoothstep(0.45, 0.55, fract(vSeed * 13.7)) * uMetalMix;
        float blockTone = fract(vSeed * 5.3);
        // Smooth cast concrete: per-block tone, large soft mottling, faint pour lines, very light panel relief
        float mott = fbm3(vObjPos * 0.09 + vSeed * 11.0);
        vec3 albedo = mix(uBlockDark, uBlockLight, blockTone * 0.6 + mott * 0.3 + panelH * 0.1);
        albedo = mix(albedo, albedo * 1.22 + vec3(0.03), edgeWear * (0.2 + 0.4 * isMetal));
        albedo *= (0.8 + 0.2 * panelAO);

        // =====================================================================
        // FAKED GLOBAL ILLUMINATION & PBR SPECULAR
        // =====================================================================
        // 1. Central vanishing-point volumetric core light (strongest on inward-facing corridor faces!)
        vec3 corePos = vec3(0.0, 2.0, -320.0);
        vec3 toCore = corePos - vWorldPos;
        float coreDist = length(toCore);
        vec3 Lcore = toCore / max(coreDist, 0.001);
        // Soft shadow from the core, a large glowing source: the penumbra widens with the gap between blocker and
        // receiver (blocker search, then a filter sized to it), so shadows read as soft shapes, not hard fragments
        float coreLit = 1.0;
        vec4 lc = uCoreLightVP * vec4(vWorldPos, 1.0);
        if (lc.w > 0.0) {
          vec2 luv = lc.xy / lc.w * 0.5 + 0.5;
          if (all(greaterThan(luv, vec2(0.0))) && all(lessThan(luv, vec2(1.0)))) {
            float bias = 0.6 + coreDist * 0.006;
            const float LIGHT_SIZE = 8.0;
            float uvPerUnit = 1.0 / (3.46 * coreDist);
            float searchR = min(LIGHT_SIZE * uvPerUnit, 0.02);
            float bSum = 0.0, bN = 0.0;
            for (int j = -2; j <= 2; j++) {
              for (int i = -2; i <= 2; i++) {
                float st = texture2D(uCoreShadow, luv + vec2(float(i), float(j)) * searchR * 0.5).r;
                if (st < coreDist - bias) { bSum += st; bN += 1.0; }
              }
            }
            if (bN > 0.0) {
              float dB = bSum / bN;
              float pen = LIGHT_SIZE * (coreDist - dB) / max(dB, 1.0);
              float kr = clamp(pen * 0.5 * uvPerUnit, 1.5 / 1024.0, 0.009);
              float sum = 0.0;
              for (int j = 0; j < 5; j++) {
                for (int i = 0; i < 5; i++) {
                  vec2 o = (vec2(float(i), float(j)) - 2.0) * kr * 0.5;
                  sum += coreShadowBilinear(luv + o, coreDist - bias);
                }
              }
              coreLit = sum / 25.0;
            }
            coreLit = mix(0.3, 1.0, coreLit);
          }
        }
        float ndlCore = max(dot(N, Lcore), 0.0) * coreLit;
        float coreWrap = clamp(dot(N, Lcore) * 0.55 + 0.45, 0.0, 1.0) * mix(0.35, 1.0, coreLit);
        float coreAtten = 1.0 / (1.0 + coreDist * coreDist * 0.000018);

        // 2. Architectural hemisphere GI (upper skylight bounce + lower dark ambient + deep corridor AO)
        // Mass shading: the deeper into the field and the more a face turns away from the corridor, the darker
        vec3 toAx = normalize(vec3(-vWorldPos.x, -vWorldPos.y, 0.0) + vec3(1e-4));
        float facing = dot(baseN, toAx) * 0.5 + 0.5;
        float ao = (0.2 + 0.8 * vCorridorAO) * mix(0.45, 1.0, facing) * (0.7 + 0.3 * panelAO);
        vec3 hemiGI = mix(uSkyBot * 0.8, uSkyTop * 1.2 + uFogCol * 0.3, clamp(N.y * 0.5 + 0.5, 0.0, 1.0));
        // Subtle inward-facing bounce from bright corridor center
        vec3 toAxis = normalize(vec3(-vWorldPos.x, -vWorldPos.y, 0.0));
        float inward = max(dot(N, toAxis), 0.0);
        vec3 corridorGI = uFogCol * (0.2 + 0.6 * inward) * (0.30 + 0.70 * vCorridorAO);

        // 3. Crisp GGX-like brushed-metal specular + chamfered edge catch
        vec3 H = normalize(Lcore + V);
        float rough = mix(0.66, 0.20, isMetal) * (0.72 + 0.52 * panelRough);
        float specPow = mix(14.0, 110.0, (1.0 - rough) * (1.0 - rough));
        float spec = pow(max(dot(N, H), 0.0), specPow) * mix(0.16, 1.55, isMetal) * coreLit;
        float edgeSpec = pow(max(dot(N, H), 0.0), 42.0) * edgeWear * (0.45 + 0.95 * isMetal);
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.4);

        // Faint bounce off neighbouring lit faces, varying across the field so back faces aren't one flat tone
        float bounceVar = 0.5 + 0.5 * vnoise3(vWorldPos * 0.04 + vSeed * 9.0);
        vec3 bounceGI = uCoreCol * 0.05 * (1.0 - ndlCore) * bounceVar * (0.4 + 0.6 * vCorridorAO);
        vec3 col = albedo * (hemiGI + corridorGI + bounceGI + uCoreCol * (0.30 * coreWrap + 0.92 * ndlCore) * coreAtten) * ao;
        col += uCoreCol * (spec + edgeSpec) * coreAtten * (0.45 + 0.55 * panelAO);
        col += mix(uFogCol, uCoreCol, 0.55) * fresnel * (0.18 + 0.48 * isMetal + 0.36 * edgeWear) * ao;

        // 4. Portal GI bounce when a portal opens ahead
        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          vec3 pDir = toP / max(pDist, 0.001);
          float pLit = max(dot(N, pDir), 0.0);
          float pSpec = pow(max(dot(N, normalize(pDir + V)), 0.0), 32.0) * step(0.0, dot(N, pDir));
          float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0013);
          col += (albedo * 3.2 * pLit + vec3(pSpec * 0.85)) * uAccent * pAtten * uPortalOpen;
        }

        // 5. Intentional recessed architectural light-slit grilles on ~12% of hero monoliths (inward-facing!)
        // A single precise light slot along the inward face of ~1 block in 10
        vec3 slotGlow = vec3(0.0);
        if (fract(vSeed * 91.7) < uSlotDensity && inward > 0.6) {
          vec2 fh = abs(baseN.x) > 0.5 ? vHalfDim.zy : vHalfDim.xz;
          vec2 fa = abs(baseN.x) > 0.5 ? vObjPos.zy : vObjPos.xz;
          float inSpan = smoothstep(fh.x - 0.4, fh.x - 0.7, abs(fa.x));
          float slot = smoothstep(0.09, 0.03, abs(fa.y)) * inSpan;
          // Light spilling onto the face around the slot
          float spill = exp(-abs(fa.y) * 1.6) * inSpan;
          // Fades out before it shrinks to a flickering tick
          float slotFar = 1.0 - smoothstep(140.0, 300.0, length(vWorldPos - cameraPosition));
          slotGlow = uEmCol * (slot * 6.0 + spill * 0.35) * slotFar;
        }

        // Volumetric atmospheric distance haze blending seamlessly into the glowing central void
        float dist = length(vWorldPos - cameraPosition);
        float fog = smoothstep(140.0, 460.0, dist);
        vec3 rd = normalize(vWorldPos - cameraPosition);
        float coreAlign = max(dot(rd, normalize(vec3(0.0, 0.03, -1.0))), 0.0);
        vec3 fogCol = mix(uFogCol * 0.3, uCoreCol * 0.4 + uFogCol * 0.3, pow(coreAlign, 9.0));
        col = mix(col, fogCol, fog);
        // Slots shine through the haze (bright enough to bloom)
        col += slotGlow * (1.0 - fog * 0.6);

        gl_FragColor = vec4(col, farAlpha);
      }
    `,
  });
  blockMesh.material = blockMat;
  scene.add(blockMesh);

  // Distance map seen from the core light, rendered each frame from the same block placement
  const CORE_POS = new Vector3(0, 2, -320);
  const coreShadowRT = new WebGLRenderTarget(1024, 1024, { type: HalfFloatType, minFilter: NearestFilter, magFilter: NearestFilter });
  const coreCam = new PerspectiveCamera(120, 1, 2, 800);
  coreCam.position.copy(CORE_POS);
  coreCam.lookAt(0, 2, 0);
  coreCam.updateMatrixWorld();
  blockMat.uniforms.uCoreShadow.value = coreShadowRT.texture;
  blockMat.uniforms.uCoreLightVP.value.multiplyMatrices(coreCam.projectionMatrix, coreCam.matrixWorldInverse);
  const coreDepthMat = new ShaderMaterial({
    uniforms: blockMat.uniforms,
    vertexShader: blockMat.vertexShader,
    fragmentShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() { gl_FragColor = vec4(length(vWorldPos - vec3(0.0, 2.0, -320.0))); }
    `,
    side: DoubleSide,
  });
  const shadowScene = new Scene();
  const shadowBlocks = new InstancedMesh(blockGeo, coreDepthMat, blockCount);
  shadowBlocks.instanceMatrix = blockMesh.instanceMatrix;
  shadowBlocks.frustumCulled = false;
  shadowScene.add(shadowBlocks);
  const shadowClear = new Color(1e4, 1e4, 1e4);
  const prevClear = new Color();
  function renderCoreShadow(renderer) {
    const prevTarget = renderer.getRenderTarget();
    renderer.getClearColor(prevClear);
    const prevAlpha = renderer.getClearAlpha();
    renderer.setRenderTarget(coreShadowRT);
    renderer.setClearColor(shadowClear, 1);
    renderer.clear(true, true, false);
    renderer.render(shadowScene, coreCam);
    renderer.setClearColor(prevClear, prevAlpha);
    renderer.setRenderTarget(prevTarget);
  }

  // Light shafts: from each pixel, step toward the core on screen and count where the open sky shows through the blocks
  const shaftMat = new ShaderMaterial({
    uniforms: {
      ...depthLayerUniforms,
      uCoreCol: skyMat.uniforms.uCoreCol,
      uStrength: { value: 1.0 },
    },
    vertexShader: /* glsl */ `
      varying vec4 vCore;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vCore = projectionMatrix * viewMatrix * vec4(cameraPosition + normalize(vec3(0.0, 0.03, -1.0)) * 500.0, 1.0);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec4 vCore;
      uniform sampler2D uSceneDepth;
      uniform vec2 uDepthInvRes;
      uniform vec3 uCoreCol;
      uniform float uStrength;
      void main() {
        vec2 uv = gl_FragCoord.xy * uDepthInvRes;
        vec4 cc = vCore;
        if (cc.w <= 0.0) discard;
        vec2 cuv = cc.xy / cc.w * 0.5 + 0.5;
        const int TAPS = 28;
        vec2 stepUv = (cuv - uv) / float(TAPS);
        float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
        vec2 p = uv + stepUv * jitter;
        float lit = 0.0;
        float w = 1.0;
        float wSum = 0.0;
        for (int i = 0; i < TAPS; i++) {
          float open = step(0.99999, texture2D(uSceneDepth, clamp(p, 0.0, 1.0)).x);
          lit += open * w;
          wSum += w;
          w *= 0.93;
          p += stepUv;
        }
        lit /= wSum;
        // Strongest near the core, fading out toward the frame edges
        float r = length((uv - cuv) * vec2(uDepthInvRes.y / uDepthInvRes.x, 1.0));
        float fall = exp(-r * 3.6);
        vec3 col = uCoreCol * lit * fall * 0.2 * uStrength;
        gl_FragColor = vec4(col, 0.0);
      }
    `,
    side: BackSide,
    depthTest: false,
    depthWrite: false,
  });
  const shaftMesh = new Mesh(new SphereGeometry(30, 16, 12), shaftMat);
  shaftMesh.frustumCulled = false;
  const lateScene = new Scene();
  lateScene.add(shaftMesh);

  // 3. Fine Atmospheric Dust Motes drifting through the volumetric light shafts
  const sparks = createStreakField({
    count: 160,
    rMin: 2.5,
    rMax: 30,
    baseLength: 0.3,
    baseWidth: 0.06,
    goldRatio: 0.6,
    speedScale: 1.25,
  });
  sparks.mesh.renderOrder = 2;
  scene.add(sparks.mesh);

  return {
    name: "blocks",
    lateScene,
    setGlowLines(v) {
      glowScale = v;
      blockMat.uniforms.uSlotDensity.value = Math.min(1, slotBase * glowScale);
    },
    label: "Abstract Blocks",
    scene,
    applyVariation({ palette, dist, seed }) {
      const rnd = seed != null;
      const skyTop = dist.skyTop ? new Color(...dist.skyTop) : palette.bg.clone();
      const skyBot = dist.skyBot ? new Color(...dist.skyBot) : palette.bg.clone().multiplyScalar(0.6);
      const coreCol = dist.coreCol ? new Color(...dist.coreCol) : palette.accent.clone().multiplyScalar(1.3);
      const fogCol = dist.fogCol ? new Color(...dist.fogCol) : palette.primary.clone().multiplyScalar(0.5);
      const blockDark = dist.blockDark ? new Color(...dist.blockDark) : new Color(0.08, 0.09, 0.11);
      const blockLight = dist.blockLight ? new Color(...dist.blockLight) : new Color(0.28, 0.30, 0.32);
      const emCol = dist.emCol ? new Color(...dist.emCol) : palette.accent.clone().multiplyScalar(1.4);

      skyMat.uniforms.uSkyTop.value.copy(skyTop);
      skyMat.uniforms.uSkyBot.value.copy(skyBot);
      skyMat.uniforms.uCoreCol.value.copy(coreCol);
      skyMat.uniforms.uFogCol.value.copy(fogCol);
      skyMat.uniforms.uAccent.value.copy(palette.accent);

      blockMat.uniforms.uSkyTop.value.copy(skyTop);
      blockMat.uniforms.uSkyBot.value.copy(skyBot);
      blockMat.uniforms.uCoreCol.value.copy(coreCol);
      blockMat.uniforms.uFogCol.value.copy(fogCol);
      blockMat.uniforms.uBlockDark.value.copy(blockDark);
      blockMat.uniforms.uBlockLight.value.copy(blockLight);
      blockMat.uniforms.uEmCol.value.copy(emCol);
      blockMat.uniforms.uAccent.value.copy(palette.accent);
      shaftStrength = (dist.shaftStrength ?? 1.0) * (rnd ? 0.7 + Math.random() * 0.5 : 1.0);
      // Share of blocks carrying a glowing light slot; the panel's Glow Lines slider scales it
      slotBase = rnd ? 0.02 + Math.pow(Math.random(), 1.6) * 0.5 : (dist.slotDensity ?? 0.1);
      blockMat.uniforms.uSlotDensity.value = Math.min(1, slotBase * glowScale);
      blockMat.uniforms.uMetalMix.value = rnd ? Math.max(0.1, Math.min(0.95, (dist.metalMix ?? 0.4) + (Math.random() - 0.5) * 0.45)) : (dist.metalMix ?? 0.4);
      blockMat.uniforms.uMode.value = rnd ? Math.floor(Math.random() * 4) : (dist.mode ?? 0);
      blockMat.uniforms.uCorridorRadius.value = (dist.corridorRadius ?? 1.0) * (rnd ? 0.80 + Math.random() * 0.44 : 1.0);
      blockMat.uniforms.uStretchZ.value = (dist.stretchZ ?? 1.1) * (rnd ? 0.72 + Math.random() * 0.62 : 1.0);

      sparks.material.uniforms.uWarmColor.value.setRGB(2.4, 0.9, 0.22);
      sparks.material.uniforms.uCoolColor.value.setRGB(0.25, 1.1, 1.4);
    },
    update(ctx) {
      sky.position.copy(ctx.camPos);
      shaftMesh.position.copy(ctx.camPos);
      shaftMat.uniforms.uStrength.value = shaftStrength;
      skyMat.uniforms.uTime.value = ctx.time;
      skyMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      skyMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      blockMat.uniforms.uTime.value = ctx.time;
      blockMat.uniforms.uFlightCam.value.copy(ctx.camPos);
      if (ctx.renderer) renderCoreShadow(ctx.renderer);
      blockMat.uniforms.uTravelZ.value = ctx.travelZ;
      blockMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      blockMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      sparks.material.uniforms.uTime.value = ctx.time;
      sparks.material.uniforms.uTravelZ.value = ctx.travelZ;
      sparks.material.uniforms.uBoost.value = ctx.boost;
      sparks.material.uniforms.uPortalPos.value.copy(ctx.portalPos);
      sparks.material.uniforms.uPortalOpen.value = ctx.portalOpen;
    },
  };
}

export const WORLD_ORDER = [
  "space",
  "water",
  "spires",
  "clouds",
  "peaks",
  "blocks",
  "dunes",
  "crystal",
  "volcanic",
  "grid",
];

export function createWorlds(nebula) {
  const noiseLUT = createNoiseLUT();
  const list = [
    createSpaceWorld(nebula),
    createWaterWorld(),
    createCloudsWorld(),
    createBlocksWorld(),
    ...createExtraWorlds(NOISE_GLSL, createStreakField, { createAncientRingArches }),
  ];
  // Automatically bind shared hardware-bilinear 2D/3D noise LUT and per-world procedural travelZ seed offset!
  for (const w of list) {
    for (const sc of [w.scene, w.lateScene, w.overlayScene]) {
      sc?.traverse((obj) => {
        const m = obj.material;
        if (m && m.uniforms && !m.uniforms.uNoiseLUT) {
          m.uniforms.uNoiseLUT = { value: noiseLUT };
        }
      });
    }
    let seedZ = 0.0;
    const origApply = w.applyVariation.bind(w);
    const origUpdate = w.update.bind(w);
    const seededCtx = {};
    w.applyVariation = (variation) => {
      seedZ = variation && variation.seed != null ? variation.seed * 6000.0 : 0.0;
      return origApply(variation);
    };
    w.extraScenes = [];
    if (w.skyMesh) {
      w.halfSky = createHalfResSky(w.skyMesh, 0.5, { temporal: w.name === "spires", post: w.skyPost || null });
      w.extraScenes.push(w.halfSky.scene);
    }
    if (w.lateScene) w.extraScenes.push(w.lateScene);
    if (w.overlayScene) w.extraScenes.push(w.overlayScene);
    w.update = (ctx) => {
      Object.assign(seededCtx, ctx);
      seededCtx.travelZ = ctx.travelZ + seedZ;
      const result = origUpdate(seededCtx);
      const t = ctx.target;
      if (w.halfSky && ctx.renderer && ctx.camera && t) {
        w.halfSky.render(ctx.renderer, ctx.camera, t.width, t.height, t.scissor, seededCtx.travelZ, w.skyDriftX ? w.skyDriftX(ctx.time) : 0);
      }
      return result;
    };
  }
  const byName = Object.fromEntries(list.map((w) => [w.name, w]));
  return { list, byName };
}
