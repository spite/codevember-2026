import {
  Scene,
  Mesh,
  InstancedMesh,
  ShaderMaterial,
  SphereGeometry,
  PlaneGeometry,
  BoxGeometry,
  IcosahedronGeometry,
  CylinderGeometry,
  TorusGeometry,
  Object3D,
  Vector2,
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
  InstancedBufferAttribute,
  BufferGeometry,
  Float32BufferAttribute,
  DataTexture,
  RGBAFormat,
  RepeatWrapping,
  LinearMipmapLinearFilter,
  LinearFilter,
  FloatType,
  NearestFilter,
} from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { depthLayerUniforms, sceneDistanceGLSL } from "./depthLayer.js";
import { createMountainPeaksWorld } from "./peaks.js";
import { createDesertDunesWorld } from "./dunes.js";
import { createVolcanicRiftWorld } from "./volcanic.js";
import { createMirrorGridWorld } from "./grid.js";

// Shared twilight sky dome used across atmospheric worlds (spires, peaks, dunes, volcanic, grid)
function createAtmosphericSky(NOISE_GLSL, { starStrength = 2.4, hazePower = 12.0, upperDark = 0.75 } = {}) {
  const skyGeo = new SphereGeometry(650, 48, 32);
  const skyMat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uBg: { value: new Color(0.008, 0.018, 0.042) },
      uPrimary: { value: new Color(0.05, 0.34, 0.58) },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSecondary: { value: new Color(0.22, 0.72, 0.98) },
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
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uBg;
      uniform vec3 uPrimary;
      uniform vec3 uAccent;
      uniform vec3 uSecondary;
      varying vec3 vDir;
      ${NOISE_GLSL}

      void main() {
        vec3 d = normalize(vDir);
        float elev = max(d.y, 0.0);
        vec3 horizon = mix(uPrimary * 0.75, uAccent * 0.35 + uPrimary * 0.45, 0.42);
        vec3 col = mix(horizon, uBg * ${upperDark.toFixed(2)}, pow(clamp(elev * 2.1, 0.0, 1.0), 0.62));

        float band = exp(-abs(d.y) * ${hazePower.toFixed(1)});
        col += mix(uSecondary, uAccent, 0.48) * band * 0.36;

        if (d.y > 0.01) {
          vec2 suv = d.xz / (d.y + 0.25);
          float w = fbm2(suv * 0.8 + vec2(0.0, uTime * 0.012));
          col += uPrimary * 0.35 * smoothstep(0.42, 0.85, w) * smoothstep(0.01, 0.28, d.y);
          float st = starLayer(d, 125.0, 0.92, uTime);
          col += vec3(0.86, 0.92, 1.0) * st * ${starStrength.toFixed(2)} * smoothstep(0.04, 0.30, d.y);
        }

        vec3 pDir = normalize(uPortalPos);
        float pAlign = max(dot(d, pDir), 0.0);
        col += uAccent * 0.72 * pow(pAlign, 9.0) * (0.3 + 0.8 * uPortalOpen);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const mesh = new Mesh(skyGeo, skyMat);
  return { mesh, material: skyMat };
}

// ---------------------------------------------------------------------------
// WORLD 5: CLOUD SPIRES (Volumetric Sky, Sculpted Cloud Sea & 4 Architectural Spire/Ruin Archetypes)
// ---------------------------------------------------------------------------
// Towers rendered from the sun into a depth map; the cloud-sea raymarch samples it per step for volumetric shadows

// Long tower shadows on the cloud sea, from the visible sun. Each tower is a leaning, tapered volume read from a
// small float texture the CPU fills every frame with exactly the placement the tower vertex shader uses.
const TOWER_SLOTS = 256;
// The analytic test above runs once per frame into a top-down map of the cloud sea; the clouds just read it
// Per-frame top-down map of the space ahead: each texel holds the height below which that column is in tower shadow.
// The clouds and the light shafts both read it, so they always agree.
const SHADOW_MAP_GLSL = /* glsl */ `
uniform sampler2D uShadowMap;
uniform vec4 uShadowRect; // min x, near z, 1 / width, 1 / depth
// x: height below which the column is shadowed, y: how strongly (soft side edges and towers still fading in)
vec2 shadowHeight(vec2 xz) {
  // v is warped (square root of the distance) so texels are densest right in front of the camera
  vec2 uv = vec2((xz.x - uShadowRect.x) * uShadowRect.z, sqrt(max((uShadowRect.y - xz.y) * uShadowRect.w, 0.0)));
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return vec2(-80.0, 0.0);
  return texture2D(uShadowMap, uv).rg;
}
float towerLight(vec3 p) {
  vec2 sh = shadowHeight(p.xz);
  return 1.0 - sh.y * (1.0 - smoothstep(sh.x - 3.0, sh.x + 3.0, p.y));
}
`;
const SEA_CLOUD_GLSL = /* glsl */ `
      // Extinction of the cloud sea, shared by the sky and the tower burial so they always agree
      #define CLOUD_SIGMA 0.32
      // 3D volumetric density for the infinite lower cloud sea beneath the spires
      float sampleSeaCloud(vec3 p, float yMin, float yMax, float t, float travelZ, bool hiDetail) {
        float hFrac = clamp((p.y - yMin) / max(yMax - yMin, 1.0), 0.0, 1.0);
        if (hFrac <= 0.0 || hFrac >= 1.0) return 0.0;
        // Wind carries the whole sea sideways (the half-res sky's reprojection follows the same drift)
        vec2 wuv = vec2(p.x - uCloudDrift, p.z - travelZ);
        vec2 q = wuv * 0.011;

        // Soft rounded cumulus billows & gentle shadowed cloud valleys (no sharp ridged peaks!)
        float macro = fbm2(q);
        float puffDom = fbm2(q * 2.1 + vec2(macro * 0.9, -t * 0.035));
        float rounded = smoothstep(0.18, 0.86, macro * 0.62 + puffDom * 0.38);
        float cloudTopH = clamp(0.16 + pow(rounded, 0.78) * 0.74, 0.14, 0.94);
        // Fluffy billowing cloud deck fading softly at the rounded top boundary
        float d = smoothstep(cloudTopH + 0.18, cloudTopH - 0.22, hFrac) * smoothstep(0.0, 0.12, hFrac);
        if (d <= 0.002) return 0.0;

        if (hiDetail) {
          // Billows slowly rise and dissolve
          float puff = fbm3(vec3(wuv * 0.036, hFrac * 2.6 - t * 0.06));
          float wisps = fbm3(vec3(wuv * 0.082, hFrac * 4.8 - t * 0.1));
          float erode = ((1.0 - puff) * 0.65 + (1.0 - wisps) * 0.35) * smoothstep(0.22, 0.92, hFrac);
          d = clamp((d - erode * 0.56) * 1.55, 0.0, 1.0);
        }
        return d;
      }

`;
const TOWER_SHADOW_HEIGHT_GLSL = /* glsl */ `
uniform sampler2D uTowerA; // x, z, base radius, top y
uniform sampler2D uTowerB; // x lean per unit of height, fade
uniform float uTowerCount;
// Height below which a point at xz is shadowed: for each tower the sun ray, rising as it travels, clears the tower top
// once the start height exceeds top - rise * distance. The slope keeps its full height; side softness and a tower's
// fade-in go into a separate strength, so a fading tower's shadow fades instead of sinking through the clouds.
vec2 towerShadowHeight(vec2 xz, vec3 sunDir) {
  vec2 L = sunDir.xz;
  float lh = length(L);
  if (lh < 1e-4) return vec2(-80.0, 0.0);
  vec2 Ln = L / lh;
  float rise = sunDir.y / lh;
  float h = -80.0;
  float g = 0.0;
  for (int i = 0; i < ${TOWER_SLOTS}; i++) {
    if (float(i) >= uTowerCount) break;
    vec2 tuv = vec2((float(i) + 0.5) / ${TOWER_SLOTS}.0, 0.5);
    vec4 a = texture2D(uTowerA, tuv);
    vec4 b = texture2D(uTowerB, tuv);
    vec2 rel = a.xy - xz;
    float s = dot(rel, Ln);
    if (s <= 0.0) continue;
    float hs = a.w - rise * s;
    // A leaning tower: the shadow edge forms where the ray clears it, so take the axis at that height
    vec2 axis = a.xy + vec2(b.x * max(hs + 28.0, 0.0), 0.0);
    vec2 rel2 = axis - xz;
    float d = abs(rel2.x * Ln.y - rel2.y * Ln.x);
    float r = a.z * 0.75;
    float pen = 1.5 + s * 0.012;
    float occ = (1.0 - smoothstep(r - pen, r + pen, d)) * b.y;
    if (occ > 0.01) {
      h = max(h, hs);
      g = max(g, occ);
    }
  }
  return vec2(h, g);
}
`;
const TOWER_SHADOW_GLSL = /* glsl */ `
uniform sampler2D uTowerA; // x, z, base radius, top y
uniform sampler2D uTowerB; // x lean per unit of height, fade
uniform float uTowerCount;
float towerShadow(vec3 p, vec3 sunDir) {
  vec2 L = sunDir.xz;
  float lh = length(L);
  if (lh < 1e-4) return 1.0;
  vec2 Ln = L / lh;
  float rise = sunDir.y / lh;
  float lit = 1.0;
  for (int i = 0; i < ${TOWER_SLOTS}; i++) {
    if (float(i) >= uTowerCount) break;
    vec2 tuv = vec2((float(i) + 0.5) / ${TOWER_SLOTS}.0, 0.5);
    vec4 a = texture2D(uTowerA, tuv);
    vec4 b = texture2D(uTowerB, tuv);
    vec2 rel = a.xy - p.xz;
    float s = dot(rel, Ln);
    if (s <= 0.0) continue;
    float hy = p.y + rise * s;
    if (hy >= a.w) continue;
    float above = max(hy + 28.0, 0.0);
    vec2 axis = a.xy + vec2(b.x * above, 0.0);
    vec2 rel2 = axis - p.xz;
    float d = abs(rel2.x * Ln.y - rel2.y * Ln.x);
    float r = a.z * mix(1.0, 0.45, clamp(above / max(a.w + 28.0, 1.0), 0.0, 1.0));
    // Penumbra widens with distance from the tower, like the shadow of a real (half-degree) sun
    float pen = 1.5 + s * 0.012;
    float occ = 1.0 - smoothstep(r - pen, r + pen, d);
    occ *= smoothstep(a.w, a.w - 8.0, hy) * b.y;
    lit *= 1.0 - occ;
  }
  return lit;
}
`;

function createCloudSpiresWorld(NOISE_GLSL, createStreakField, helpers = {}) {
  const scene = new Scene();
  const towerDataA = new Float32Array(TOWER_SLOTS * 4);
  const towerDataB = new Float32Array(TOWER_SLOTS * 4);
  const makeTowerTex = (data) => {
    const t = new DataTexture(data, TOWER_SLOTS, 1, RGBAFormat, FloatType);
    t.minFilter = NearestFilter;
    t.magFilter = NearestFilter;
    return t;
  };
  const towerTexA = makeTowerTex(towerDataA);
  const towerTexB = makeTowerTex(towerDataB);
  const towerRecords = [];

  // 1. Rich Volumetric High-Altitude Sky (Rayleigh/Mie atmosphere + 28-step curved-slab 3D cumulus + cirrus + stars)
  const skyGeo = new SphereGeometry(650, 48, 32);
  const skyMat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSunDir: { value: new Vector3(0.34, 0.16, -0.93).normalize() },
      uSunCol: { value: new Color(2.55, 1.48, 0.72) },
      uSkyZenith: { value: new Color(0.05, 0.14, 0.34) },
      uSkyHorizon: { value: new Color(0.76, 0.48, 0.30) },
      uCloudDark: { value: new Color(0.16, 0.21, 0.34) },
      uCloudCover: { value: 0.48 },
      uCloudY: { value: -12.5 },
      uStarVis: { value: 0.0 },
      uLightning: { value: 0.0 },
      uFlash: { value: 0.0 },
      uFrame: { value: 0 },
      uCloudDrift: { value: 0 },
      uLightningSeed: { value: 0.0 },
      uCityGlow: { value: 0.0 },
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
      uniform float uCloudY;
      uniform float uStarVis;
      uniform float uLightning;
      uniform float uFlash;
      uniform float uFrame;
      uniform float uCloudDrift;
      uniform float uLightningSeed;
      uniform float uCityGlow;
      varying vec3 vDir;
      ${NOISE_GLSL}
      ${SHADOW_MAP_GLSL}

      float hgPhase(float cosTheta, float g) {
        float g2 = g * g;
        return (1.0 - g2) / (4.0 * 3.14159 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
      }

      float sampleUpperCloud(vec3 p, float hFrac, float cover, float t, float travelZ, bool hiDetail) {
        if (hFrac <= 0.0 || hFrac >= 1.0) return 0.0;
        vec2 q = (p.xz + vec2(t * 7.5, -travelZ * 0.45)) * 0.00082;
        float macro = fbm2(q * 0.56 + vec2(4.1, -2.7));
        float body3 = fbm3(vec3(q * 1.42, hFrac * 1.65 + 0.2));
        float raw = smoothstep(0.28, 0.74, mix(macro, body3, 0.48));
        float cov = smoothstep(1.0 - cover * 1.05, 1.0 - cover * 1.05 + 0.34, raw);
        if (cov <= 0.001) return 0.0;
        float topH = 0.30 + 0.70 * cov;
        float hProf = smoothstep(0.0, 0.14, hFrac) * smoothstep(topH, topH * 0.36, hFrac);
        float d = cov * hProf;
        if (d <= 0.001) return 0.0;
        if (hiDetail) {
          float p1 = fbm3(vec3(q * 3.6 + vec2(0.0, t * 0.02), hFrac * 4.0));
          float p2 = 1.0 - abs(vnoise3(vec3(q * 7.6, hFrac * 7.5)) * 2.0 - 1.0);
          float erode = ((1.0 - p1) * 0.65 + p2 * 0.35) * (0.46 + 0.22 * hFrac);
          d = clamp((d - erode * (1.0 - d * 0.5)) * 2.1, 0.0, 1.0);
        } else {
          d = clamp(d * 1.4, 0.0, 1.0);
        }
        return d;
      }

      ${SEA_CLOUD_GLSL}

      void main() {
        vec3 d = normalize(vDir);
        float elev = max(d.y, 0.0);
        float sunAlign = max(dot(d, uSunDir), 0.0);

        // Interleaved Gradient Noise dither for smooth, tile-free volumetric marching
        // Jitter changes every frame; the half-res sky's temporal accumulation averages it out
        float bayer = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + uFrame * 0.618034);
        float depthT = 0.0;
        float depthW = 0.0;

        // Rich Rayleigh sky gradient + glowing atmospheric horizon belt
        vec3 col = mix(uSkyHorizon, uSkyZenith, pow(clamp(elev * 1.9, 0.0, 1.0), 0.56));
        float horizBand = exp(-abs(d.y) * 11.0);
        col += mix(uSkyHorizon, uSunCol * 0.50, 0.48 * pow(sunAlign, 2.2)) * horizBand * 0.36;

        // Crisp sun disc + Mie aureole
        col += uSunCol * (0.12 * pow(sunAlign, 8.0) + 0.55 * pow(sunAlign, 60.0));
        col += uSunCol * smoothstep(0.9988, 0.9996, sunAlign) * 4.2;

        // High-altitude sunlit cirrus bands
        if (d.y > 0.01) {
          vec2 cUv = (d.xz / (d.y + 0.18)) * 0.72 + vec2(uTime * 0.007, -uTravelZ * 0.0004);
          float w1 = fbm2(cUv * vec2(1.5, 0.45));
          float w2 = fbm2(cUv * vec2(3.2, 1.1) + vec2(w1 * 1.4, -w1 * 0.8));
          float cMask = smoothstep(0.54, 0.88, w1 * 0.55 + w2 * 0.45) * smoothstep(0.01, 0.24, d.y) * 0.55;
          vec3 cLit = mix(uSkyHorizon * 0.92 + vec3(0.14), uSunCol * 0.82, 0.42 + 0.48 * pow(sunAlign, 3.0));
          col = mix(col, cLit, clamp(cMask * 0.52, 0.0, 0.58));

          if (uStarVis > 0.01) {
            float st = starLayer(d, 155.0, 0.935, uTime);
            col += mix(vec3(0.84, 0.92, 1.0), vec3(1.0, 0.90, 0.78), hash13(floor(d * 155.0))) * st * 2.8 * smoothstep(0.04, 0.30, d.y) * uStarVis;
          }
        }

        // Curved-slab 28-step volumetric upper cumulus clouds
        if (d.y > 0.0 && uCloudCover > 0.05) {
          const float PLANET_R = 14000.0;
          float h0 = 210.0, h1 = 640.0;
          float b = PLANET_R * d.y;
          float t0 = -b + sqrt(max(b * b + 2.0 * PLANET_R * h0 + h0 * h0, 0.0));
          float t1 = min(-b + sqrt(max(b * b + 2.0 * PLANET_R * h1 + h1 * h1, 0.0)), 5200.0);
          if (t1 > t0 + 1.0) {
            const int STEPS = 16;
            float dt = (t1 - t0) / float(STEPS);
            float phase = mix(hgPhase(dot(d, uSunDir), -0.24), hgPhase(dot(d, uSunDir), 0.72), 0.70) * 4.0 + 0.36;
            float flashPulse = uFlash;

            vec3 accum = vec3(0.0);
            float trans = 1.0;
            for (int i = 0; i < STEPS; i++) {
              if (trans < 0.03) break;
              float t = t0 + (float(i) + bayer) * dt;
              vec3 p = d * t;
              float alt = length(p + vec3(0.0, PLANET_R, 0.0)) - PLANET_R;
              float hFrac = clamp((alt - h0) / (h1 - h0), 0.0, 1.0);
              float dens = sampleUpperCloud(p, hFrac, uCloudCover, uTime, uTravelZ, true);
              if (dens > 0.004) {
                float stepA = 1.0 - exp(-dens * 0.022 * dt);
                float sunOpt = 0.0;
                if (dens > 0.015) {
                  for (int s = 1; s <= 2; s++) {
                    vec3 sp = p + uSunDir * (float(s) * float(s) * 42.0);
                    float sH = clamp((length(sp + vec3(0.0, PLANET_R, 0.0)) - PLANET_R - h0) / (h1 - h0), 0.0, 1.0);
                    if (sH < 1.0) sunOpt += sampleUpperCloud(sp, sH, uCloudCover, uTime, uTravelZ, false) * (float(s) * 48.0);
                  }
                }
                sunOpt *= 0.024;
                float ms = exp(-sunOpt) * (1.0 - 0.70 * exp(-sunOpt * 2.2)) + 0.25 * exp(-sunOpt * 0.26);
                vec3 amb = mix(uCloudDark * 0.9, uSkyHorizon * 0.65 + uSkyZenith * 0.5, 0.18 + 0.82 * hFrac);
                vec3 dirL = uSunCol * ms * phase * 0.68;
                if (flashPulse > 0.01) {
                  float boltCell = smoothstep(0.35, 0.85, vnoise2(p.xz * 0.0009 + vec2(uLightningSeed * 3.7)));
                  dirL += vec3(0.65, 0.84, 1.45) * flashPulse * boltCell * (1.2 - hFrac * 0.7) * 2.6;
                }
                float aerial = (1.0 - exp(-t * 0.00018)) * 0.58;
                accum += trans * stepA * mix(amb + dirL, uSkyHorizon, aerial);
                trans *= (1.0 - stepA);
              }
            }
            col = mix(col, accum + col * trans, smoothstep(0.0, 0.04, d.y));
          }
        }

        // TRUE 3D RAYMARCHED VOLUMETRIC LOWER CLOUD SEA (replaces solid ground mesh completely!)
        if (d.y < -0.002) {
          float yTop = uCloudY + 12.0;
          float yBot = uCloudY - 34.0;
          float tEnter = max((yTop - cameraPosition.y) / d.y, 0.0);
          float tExit = min((yBot - cameraPosition.y) / d.y, 520.0);
          if (tExit > tEnter + 0.5) {
            const int SEA_STEPS = 28;
            float dt = (tExit - tEnter) / float(SEA_STEPS);
            float phase = mix(hgPhase(dot(d, uSunDir), -0.22), hgPhase(dot(d, uSunDir), 0.65), 0.62) * 3.6 + 0.42;
            float flashPulse = uFlash;

            vec3 accum = vec3(0.0);
            float trans = 1.0;
            for (int i = 0; i < SEA_STEPS; i++) {
              if (trans < 0.03) break;
              float t = tEnter + (float(i) + bayer) * dt;
              vec3 p = cameraPosition + d * t;
              float dens = sampleSeaCloud(p, yBot, yTop, uTime, uTravelZ, t < 260.0);
              if (dens > 0.004) {
                float stepA = 1.0 - exp(-dens * CLOUD_SIGMA * dt);
                // Directional sun self-shadowing (1 tap beyond 240m where aerial haze softens detail)
                float sunOpt = sampleSeaCloud(p + uSunDir * 11.0, yBot, yTop, uTime, uTravelZ, false) * 1.55;
                if (t < 240.0) {
                  sunOpt += sampleSeaCloud(p + uSunDir * 22.0, yBot, yTop, uTime, uTravelZ, false) * 2.15;
                } else {
                  sunOpt *= 2.2;
                }
                float hNorm = clamp((p.y - yBot) / (yTop - yBot), 0.0, 1.0);
                float beer = exp(-sunOpt * 1.55);
                float powder = 1.0 - 0.72 * exp(-sunOpt * 2.6);
                float ms = beer * powder + 0.14 * exp(-sunOpt * 0.34);

                // Volumetric tower shadow: lit only above the height the towers shade at this column
                float towerSh = towerLight(p);
                vec3 amb = mix(uCloudDark * 0.25, uSkyHorizon * 0.36 + uSkyZenith * 0.3, pow(hNorm, 1.35)) * mix(0.65, 1.0, towerSh);
                vec3 dirL = uSunCol * ms * phase * 0.42 * mix(0.1, 1.0, towerSh);

                if (flashPulse > 0.01) {
                  vec2 lw = vec2(p.x, p.z - uTravelZ) * 0.008;
                  float bolt = smoothstep(0.35, 0.85, vnoise2(lw + vec2(uLightningSeed * 4.3)));
                  dirL += vec3(0.45, 0.72, 1.45) * flashPulse * bolt * (1.2 - hNorm * 0.7) * 2.2;
                }
                if (uPortalOpen > 0.01) {
                  float pDist = length(uPortalPos - p);
                  dirL += uAccent * 0.75 * exp(-pDist * 0.014) * hNorm * uPortalOpen;
                }
                // Warm light from the city's windows spilling onto the cloud tops, patchy like districts
                if (uCityGlow > 0.01) {
                  float district = smoothstep(0.35, 0.75, vnoise2(vec2(p.x, p.z - uTravelZ) * 0.012));
                  dirL += vec3(1.35, 0.72, 0.32) * uCityGlow * pow(hNorm, 2.2) * (0.3 + 0.7 * district) * 0.5;
                }

                float aerial = smoothstep(140.0, 500.0, t);
                vec3 sampleCol = mix(amb + dirL, uSkyHorizon, aerial);
                depthT += trans * stepA * t;
                depthW += trans * stepA;
                accum += trans * stepA * sampleCol;
                trans *= (1.0 - stepA);
              }
            }
            // Deep shadowed cloud floor below remaining transmittance
            vec3 deepBase = mix(uCloudDark * 0.34, uSkyHorizon * 0.88, smoothstep(160.0, 480.0, tExit));
            vec3 seaCol = accum + deepBase * trans;
            col = mix(col, seaCol, smoothstep(-0.002, -0.04, d.y));
          }
        }

        if (uPortalOpen > 0.005) {
          vec3 pDir = normalize(uPortalPos);
          float pAlign = max(dot(d, pDir), 0.0);
          col += uAccent * 0.65 * pow(pAlign, 10.0) * uPortalOpen;
          col += (uAccent + vec3(0.55)) * pow(pAlign, 85.0) * 1.4 * uPortalOpen;
        }
        // Alpha carries the cloud distance for the temporal reprojection (1e4 = sky, infinitely far)
        gl_FragColor = vec4(col, depthW > 0.02 ? depthT / depthW : 1e4);
      }
    `,
  });
  const sky = { mesh: new Mesh(skyGeo, skyMat), material: skyMat };
  sky.mesh.renderOrder = 0;
  scene.add(sky.mesh);

  // 3. Four Sculpted Architectural Tower & Ruin Archetypes (zero plain boxes!)
  const dummy = new Object3D();
  const spireGroup = new Object3D();
  const haloRecords = [];
  const towerAnchors = []; // saved for connecting distant skybridges!

  // Box spanning y0..y1 with the given width/depth fraction, centred at (cx, cz)
  function partBox(y0, y1, wx, wz, cx = 0, cz = 0, segY = 4) {
    const g = new BoxGeometry(wx, y1 - y0, wz, 2, segY, 2);
    g.translate(cx, (y0 + y1) * 0.5, cz);
    return g;
  }

  // Tapers a merged crown tower and chamfers its corners so it matches the sculpted archetypes
  function sculptTower(g, taperAmt) {
    const pa = g.attributes.position;
    for (let v = 0; v < pa.count; v++) {
      let x = pa.getX(v), y = pa.getY(v), z = pa.getZ(v);
      const taper = 1.0 - Math.pow(y, 1.1) * taperAmt;
      const ax = Math.abs(x), az = Math.abs(z);
      const bevel = ax > 0.3 && az > 0.3 ? 0.8 : 1.0;
      const flute = ax < 0.12 || az < 0.12 ? 1.04 : 1.0;
      pa.setXYZ(v, x * taper * bevel * flute, y, z * taper * bevel * flute);
    }
    g.computeVertexNormals();
    return g;
  }

  function buildSpireArchetype(archetype) {
    if (archetype === 4) {
      // Stepped block: broad shaft, two setbacks, flat roof and an antenna mast for the aviation light
      const mast = new CylinderGeometry(0.018, 0.03, 0.12, 6, 4);
      mast.translate(0, 0.94, 0);
      const g = mergeGeometries([
        partBox(0.0, 0.7, 1.0, 1.0, 0, 0, 24),
        partBox(0.7, 0.8, 0.8, 0.8),
        partBox(0.8, 0.88, 0.56, 0.56),
        mast,
      ].map((p) => p.toNonIndexed()));
      return sculptTower(g, 0.42);
    }
    if (archetype === 5) {
      // Open crown: a solid shaft topped by four corner posts tied by ring frames
      const parts = [partBox(0.0, 0.76, 0.9, 0.9, 0, 0, 24)];
      for (const [cx, cz] of [[-0.38, -0.38], [0.38, -0.38], [-0.38, 0.38], [0.38, 0.38]]) {
        parts.push(partBox(0.76, 0.99, 0.1, 0.1, cx, cz, 6));
      }
      for (const y of [0.84, 0.92, 0.985]) {
        parts.push(partBox(y - 0.008, y + 0.008, 0.86, 0.06, 0, 0.38, 1));
        parts.push(partBox(y - 0.008, y + 0.008, 0.86, 0.06, 0, -0.38, 1));
        parts.push(partBox(y - 0.008, y + 0.008, 0.06, 0.86, 0.38, 0, 1));
        parts.push(partBox(y - 0.008, y + 0.008, 0.06, 0.86, -0.38, 0, 1));
      }
      const g = mergeGeometries(parts.map((p) => p.toNonIndexed()));
      return sculptTower(g, 0.38);
    }
    // High-subdivision BoxGeometry sculpted into distinct silhouettes (pivot at base y in [0, 1])
    const geo = new BoxGeometry(1, 1, 1, 6, 28, 6);
    geo.translate(0, 0.5, 0);
    const pos = geo.attributes.position;

    for (let v = 0; v < pos.count; v++) {
      let x = pos.getX(v), y = pos.getY(v), z = pos.getZ(v);
      const ax = Math.abs(x), az = Math.abs(z);

      if (archetype === 0) {
        // Archetype 0: Stepped Art-Deco / Brutalist Ziggurat Spire with cantilevered observation collar & antenna needle
        let tier = 1.0;
        if (y > 0.88) tier = 0.14;       // needle spire summit
        else if (y > 0.72) tier = 0.46;  // upper crown setback
        else if (y > 0.46) tier = 0.72;  // mid-tower setback
        else tier = 1.02 - y * 0.18;     // broad flared base
        // Cantilevered observation deck collar at y ~ 0.72
        const collar = Math.exp(-Math.pow((y - 0.72) * 34.0, 2.0)) * 0.22;
        const rib = Math.exp(-Math.pow((y - 0.46) * 34.0, 2.0)) * 0.14;
        // Octagonal corner bevels + vertical fluted buttress ribs
        const bevel = (ax > 0.30 && az > 0.30) ? 0.84 : 1.0;
        const flute = (ax < 0.14 || az < 0.14) ? 1.08 : 1.0;
        x *= (tier + collar + rib) * bevel * flute;
        z *= (tier + collar + rib) * bevel * flute;
      } else if (archetype === 1) {
        // Archetype 1: Split Twin-Blade Citadel (bifurcated upper blades framing a central energy slit)
        const baseTaper = 1.05 - y * 0.34;
        const bevel = (ax > 0.32 && az > 0.32) ? 0.86 : 1.0;
        x *= baseTaper * bevel;
        z *= baseTaper * 0.78 * bevel;
        // Deep dramatic V-cleft splitting the upper 32% of the tower into twin soaring blades!
        if (y > 0.66) {
          const splitT = (y - 0.66) / 0.34;
          const centerDip = Math.exp(-x * x * 24.0);
          y -= centerDip * splitT * 0.24;
          x += Math.sign(x) * splitT * 0.12 * (1.0 - centerDip);
        }
      } else if (archetype === 2) {
        // Archetype 2: Ancient Weathered Ruin Monolith (diagonally sheared crumbling broken crown + carved relief ledges)
        const taper = 1.12 - y * 0.40;
        const ledge1 = Math.exp(-Math.pow((y - 0.34) * 28.0, 2.0)) * 0.15;
        const ledge2 = Math.exp(-Math.pow((y - 0.62) * 28.0, 2.0)) * 0.12;
        const erode = Math.sin(y * 19.0 + x * 7.0) * Math.cos(z * 9.0 + y * 11.0) * 0.045;
        const bevel = (ax > 0.28 && az > 0.28) ? 0.85 : 1.0;
        x *= (taper + ledge1 + ledge2 + erode) * bevel;
        z *= (taper + ledge1 + ledge2 + erode) * bevel;
        // Dramatic diagonal fracture shear & jagged broken rubble top (y > 0.72)
        const shearCut = 0.78 + x * 0.34 + z * 0.18 + Math.sin(x * 14.0 + z * 11.0) * 0.055;
        if (y > shearCut) y = shearCut;
      } else {
        // Archetype 3: Gothic Cathedral Flying-Buttress Spire (flared winged buttresses tapering to notched cathedral crown)
        const wing = (ax > 0.24 && az < 0.18) || (az > 0.24 && ax < 0.18)
          ? 1.0 + 0.45 * Math.pow(Math.max(0.0, 1.0 - y * 1.45), 1.6)
          : 1.0;
        const taper = 1.0 - Math.pow(y, 1.25) * 0.68;
        const bevel = (ax > 0.28 && az > 0.28) ? 0.80 : 1.0;
        x *= taper * wing * bevel;
        z *= taper * wing * bevel;
        if (y > 0.88) {
          const notch = Math.exp(-(x * x + z * z) * 28.0) * 0.08 * ((y - 0.88) / 0.12);
          y -= notch;
        }
      }
      pos.setXYZ(v, x, y, z);
    }
    geo.computeVertexNormals();
    return geo;
  }

  const spireMat = new ShaderMaterial({
    transparent: true,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uAccentHot: { value: new Color(1.95, 1.55, 1.0) },
      uSecondary: { value: new Color(0.22, 0.72, 0.98) },
      uSunDir: { value: new Vector3(0.34, 0.16, -0.93).normalize() },
      uSunCol: { value: new Color(2.55, 1.48, 0.72) },
      uSkyZenith: { value: new Color(0.05, 0.14, 0.34) },
      uSkyHorizon: { value: new Color(0.76, 0.48, 0.30) },
      uCloudDark: { value: new Color(0.16, 0.21, 0.34) },
      uSpireSpread: { value: 1.0 },
      uSpireHeight: { value: 1.18 },
      uCloudY: { value: -12.5 },
      uMistDensity: { value: 1.0 },
      uRuinMix: { value: 0.25 },
      uWindowGlow: { value: 0.85 },
      uFlightCamX: { value: 0 },
      uFlash: { value: 0 },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aSpirePos; // x, baseY, z, beaconPhase
      attribute vec4 aSpireDim; // width, height, depth, styleSeed
      attribute vec3 aSpireRot; // yawY, leanZ, archType (0..3)
      attribute float aPlaza; // extra street clearance where the route opens into a plaza
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uSpireSpread;
      uniform float uSpireHeight;
      uniform float uRuinMix;
      uniform float uFlightCamX;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vNormal;
      varying vec2 vUv;
      varying float vHeightNorm;
      flat varying float vPhase;
      flat varying float vStyle;
      varying float vArch;
      varying float vFarAlpha;
      varying float vFarHaze;
      varying float vTowerH;

      mat3 rotY(float a) { float c = cos(a), s = sin(a); return mat3(c,0,-s, 0,1,0, s,0,c); }
      mat3 rotZ(float a) { float c = cos(a), s = sin(a); return mat3(c,s,0, -s,c,0, 0,0,1); }

      void main() {
        float z = mod(aSpirePos.z + uTravelZ + 520.0, 548.0) - 520.0;
        vFarAlpha = smoothstep(-518.0, -400.0, z);
        // Fully hazed while fading in, so a tower appears as haze instead of a see-through ghost
        vFarHaze = smoothstep(-420.0, -300.0, z);

        float x = aSpirePos.x * uSpireSpread;
        float tLine = clamp(-z / max(-uPortalPos.z, 40.0), 0.0, 1.0);
        float corridorX = mix(uFlightCamX, uPortalPos.x, tLine);
        float minX = 24.0 + aSpireDim.x * 0.85;
        minX += aPlaza;
        if (abs(x - corridorX) < minX) {
          x = corridorX + (x >= corridorX ? 1.0 : -1.0) * minX;
        }

        float lean = aSpireRot.y * (aSpireRot.z > 1.5 && aSpireRot.z < 2.5 ? (0.45 + 0.85 * uRuinMix) : 0.15 * uRuinMix);
        mat3 R = rotZ(lean) * rotY(aSpireRot.x);
        vec3 localP = vec3(
          position.x * aSpireDim.x,
          position.y * aSpireDim.y * uSpireHeight,
          position.z * aSpireDim.z
        );
        // The towers rise from far below: the base ring is pulled down so they vanish into the cloud sea
        if (position.y < 0.001) localP.y -= 260.0;
        vec3 worldPos = vec3(x, aSpirePos.y, z) + R * localP;

        vWorldPos = worldPos;
        vObjPos = localP;
        vNormal = normalize(R * normal);
        vUv = uv;
        vHeightNorm = position.y;
        vPhase = abs(aSpirePos.w);
        vStyle = aSpireDim.w;
        vArch = aSpireRot.z;
        vTowerH = aSpireDim.y * uSpireHeight;
        gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uAccentHot;
      uniform vec3 uSecondary;
      uniform vec3 uSunDir;
      uniform vec3 uSunCol;
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform vec3 uCloudDark;
      uniform float uCloudY;
      uniform float uMistDensity;
      uniform float uRuinMix;
      uniform float uWindowGlow;
      uniform float uFlash;
      uniform float uCloudDrift;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vNormal;
      varying vec2 vUv;
      varying float vHeightNorm;
      flat varying float vPhase;
      flat varying float vStyle;
      varying float vArch;
      varying float vFarAlpha;
      varying float vFarHaze;
      varying float vTowerH;
      ${NOISE_GLSL}
      ${SEA_CLOUD_GLSL}

      void main() {
        if (vFarAlpha < 0.005) discard;
        float aaX = fwidth(vUv.x) + 1e-4;
        float aaY = fwidth(vObjPos.y) + 1e-3;
        // Transmittance of the cloud sea in front of this fragment, with the same density as the sky's cloud sea
        float cloudT = 1.0;
        vec3 inC = vec3(0.0);
        float yTop = uCloudY + 12.0;
        float yBot = uCloudY - 34.0;
        // Below the deck there is nothing but cloud
        float deckT = smoothstep(yBot - 40.0, yBot + 4.0, vWorldPos.y);
        if (deckT <= 0.0) discard;
        if (vWorldPos.y < yTop) {
          vec3 ro = cameraPosition;
          vec3 rv = vWorldPos - ro;
          float tLen = length(rv);
          vec3 rd = rv / tLen;
          float t0 = 0.0;
          float t1 = tLen;
          if (abs(rd.y) > 1e-4) {
            float ta = (yTop - ro.y) / rd.y;
            float tb = (yBot - ro.y) / rd.y;
            t0 = max(min(ta, tb), 0.0);
            t1 = min(max(ta, tb), tLen);
          }
          if (t1 > t0) {
            const int CSTEPS = 14;
            float cdt = (t1 - t0) / float(CSTEPS);
            float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
            for (int i = 0; i < CSTEPS; i++) {
              vec3 cp = ro + rd * (t0 + (float(i) + jit) * cdt);
              float dens = sampleSeaCloud(cp, yBot, yTop, uTime, uTravelZ, cdt < 30.0);
              if (dens > 0.004) {
                float a = 1.0 - exp(-dens * CLOUD_SIGMA * cdt);
                // Unshadowed version of the sky's sea shading, for where the sky behind holds no cloud
                float hN = clamp((cp.y - yBot) / (yTop - yBot), 0.0, 1.0);
                vec3 cAmb = mix(uCloudDark * 0.25, uSkyHorizon * 0.36 + uSkyZenith * 0.3, pow(hN, 1.35));
                vec3 cCol = mix(cAmb + uSunCol * 0.42 * 0.45 * (0.6 + 0.8 * hN), uSkyHorizon, smoothstep(140.0, 500.0, t0 + (float(i) + jit) * cdt));
                inC += cloudT * a * cCol;
                cloudT *= 1.0 - a;
              }
            }
          }
        }
        inC += cloudT * (1.0 - deckT) * mix(uCloudDark * 0.34, uSkyHorizon * 0.88, smoothstep(160.0, 480.0, length(vWorldPos - cameraPosition)));
        cloudT *= deckT;
        // The sky draws the cloud sea only below the horizon (same band as its blend); above it the tower shades its own
        float skyHasSea = smoothstep(-0.002, -0.04, normalize(vWorldPos - cameraPosition).y);
        // The sky behind already holds the cloud sea, so the cloud in front is shown by letting it through
        // (alpha = transmittance); lane lights glow through more than the tower, like warning lights in fog
        float lightT = pow(cloudT, 0.45);
        float a = cloudT * vFarAlpha;
        if (mix(vFarAlpha, a, skyHasSea) < 0.003 && lightT < 0.01) discard;
        vec3 baseN = normalize(vNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);
        bool isRuin = (vArch > 1.5 && vArch < 2.5);

        // Object-locked procedural architectural stone/basalt & fluted cladding relief (zero swimming!)
        vec3 tp = vObjPos * 0.18 + vec3(vPhase * 2.1);
        float n1 = fbm3(tp);
        float n2 = fbm3(tp * 3.2);
        float panelY = smoothstep(0.08, 0.02, abs(fract(vObjPos.y * 0.32) - 0.5));
        float ribX = smoothstep(0.14, 0.03, abs(fract((vObjPos.x + vObjPos.z) * 0.45) - 0.5));

        float eps = 0.12;
        vec3 g = vec3(
          fbm3(tp + vec3(eps, 0.0, 0.0)) - n1,
          fbm3(tp + vec3(0.0, eps, 0.0)) - n1,
          fbm3(tp + vec3(0.0, 0.0, eps)) - n1
        ) / eps;
        vec3 N = normalize(baseN - (g - baseN * dot(g, baseN)) * (isRuin ? 0.34 : 0.16));

        // Distinct material palette: weathered sandstone/basalt for ruins vs dark architectural titanium/slate for spires
        vec3 ruinStone = mix(vec3(0.10, 0.095, 0.09), vec3(0.24, 0.21, 0.18), smoothstep(0.22, 0.78, n1 * 0.7 + n2 * 0.3));
        vec3 spireMetal = mix(vec3(0.055, 0.068, 0.090), vec3(0.14, 0.16, 0.195), smoothstep(0.28, 0.76, n1));
        vec3 albedo = mix(spireMetal, ruinStone, isRuin ? 1.0 : uRuinMix * 0.55);
        albedo *= (1.0 - panelY * 0.28 - ribX * 0.16);

        // Sun directional + sky hemisphere ambient + subtle sunlit edge rim
        float ndl = max(dot(N, uSunDir), 0.0);
        vec3 H = normalize(V + uSunDir);
        float spec = pow(max(dot(N, H), 0.0), isRuin ? 16.0 : 48.0) * (isRuin ? 0.18 : 0.28);
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);
        vec3 amb = mix(uCloudDark * 0.72, uSkyHorizon * 0.55 + uSkyZenith * 0.45, clamp(N.y * 0.5 + 0.5, 0.0, 1.0));
        vec3 col = albedo * (amb + uSunCol * 0.72 * ndl) + uSunCol * spec * 0.45 + uSkyHorizon * fresnel * 0.07;

        col += albedo * vec3(0.7, 0.85, 1.4) * uFlash * 2.2 * (0.35 + 0.65 * max(dot(N, normalize(vec3(-0.3, 0.55, -0.4))), 0.0));

        // Local point-light illumination on towering spires facing the portal
        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          vec3 pDir = toP / max(pDist, 0.001);
          float pLit = max(dot(N, pDir), 0.0);
          float pSpec = pow(max(dot(N, normalize(pDir + V)), 0.0), isRuin ? 18.0 : 42.0) * step(0.0, dot(N, pDir));
          float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0011);
          col += (albedo * 3.0 * pLit + vec3(pSpec * 1.15)) * uAccent * pAtten * uPortalOpen;
        }

        // Architectural recessed window openings (hollow dark apertures on ruins/unlit floors, glowing HDR lights on inhabited spires!)
        float cellY = floor(vObjPos.y * 0.48);
        float cellX = floor((vObjPos.x + vObjPos.z) * 0.55);
        float litRand = hash12(vec2(cellX + vPhase * 11.0, cellY + vStyle * 23.0));
        float hueRand = hash12(vec2(cellX * 1.7 + vStyle * 31.0, cellY * 2.3 + vPhase * 7.0));
        float fy = abs(fract(vObjPos.y * 0.48) - 0.5);
        float fx = abs(fract((vObjPos.x + vObjPos.z) * 0.55) - 0.5);
        float slitY = smoothstep(0.28, 0.08, fy);
        float slitX = smoothstep(0.26, 0.06, fx);
        float hGate = smoothstep(0.18, 0.82, vHeightNorm);
        float sideFace = 1.0 - step(0.7, abs(N.y));
        // Dark hollowed-out window bays (weathered & irregular on ruined masonry, crisp bays on intact spires)
        float winBay = slitY * slitX * hGate * sideFace * step(isRuin ? 0.38 : 0.24, litRand);
        float ruinErode = isRuin ? smoothstep(0.22, 0.68, n1 * 0.65 + n2 * 0.35) : 1.0;
        col *= (1.0 - winBay * ruinErode * (isRuin ? 0.86 : 0.62));

        if (!isRuin && uWindowGlow > 0.05) {
          float slitCore = smoothstep(0.16, 0.02, fy) * smoothstep(0.15, 0.02, fx);
          // Vertical glowing architectural spine on twin-blade & cathedral spires
          float spine = smoothstep(0.12, 0.03, abs(vUv.x - 0.5)) * smoothstep(0.25, 0.88, vHeightNorm) * (vArch > 0.5 ? 0.75 : 0.35);
          float floorLit = step(0.45, hash12(vec2(cellY * 0.91 + vStyle * 13.0, vPhase)));
          float section = step(0.3, hash12(vec2(floor(cellY / 7.0) + vStyle * 5.0, vPhase * 3.1)));
          float winMask = slitY * slitX * hGate * mix(step(0.94, litRand), step(0.18, litRand) * section, floorLit);
          // Curated subset of windows shine as vivid HDR glowing lights that catch the bloom pass
          float hotWin = smoothstep(0.9, 0.97, litRand) * hGate * floorLit;
          float twinkle = 0.86 + 0.14 * sin(uTime * (1.2 + hueRand * 1.8) + litRand * 37.0);
          vec3 warmGlow = mix(vec3(1.55, 0.92, 0.36), vec3(1.65, 1.38, 0.92), hueRand);
          vec3 coolGlow = mix(uSecondary * 1.25, uAccent * 1.35, hueRand);
          vec3 winCol = mix(warmGlow, coolGlow, step(0.68, fract(vStyle + hueRand * 0.45)));
          vec3 winEmit = winCol * (winMask * 1.15 + hotWin * (slitY * slitX * 1.95 + slitCore * 2.45) * twinkle)
                       + vec3(1.25, 1.15, 0.98) * hotWin * slitCore * 1.35 * twinkle;
          col += winEmit * uWindowGlow * sideFace;
        } else if (isRuin && uWindowGlow > 0.05) {
          // Subtle faint ancient glowing runic band tucked in a weathered stone relief
          float band = smoothstep(0.018, 0.004, abs(vHeightNorm - 0.62)) * smoothstep(0.3, 0.7, n2);
          col += mix(uAccent, uSecondary, 0.4) * band * 0.85 * uWindowGlow;
        }

        vec3 laneGlow = vec3(0.0);
        // Two lanes of light per face: white lights streaming up one lane, red lights streaming down the other
        if (!isRuin && uWindowGlow > 0.05) {
          float faceId = dot(step(vec3(0.5), abs(baseN)), vec3(1.0, 2.0, 3.0)) + step(0.0, baseN.x + baseN.z) * 4.0;
          float ph = fract(vPhase * 0.37 + faceId * 0.21);
          // Under the cloud tops the lights spread into soft blurs, like warning lights in fog
          float fogDepth = clamp((uCloudY + 6.0 - vWorldPos.y) / 70.0, 0.0, 1.0);
          float spreadX = mix(0.0, 0.035, fogDepth);
          float spreadY = mix(0.0, 4.0, fogDepth);
          float laneW = 0.006;
          float edgeX = aaX + spreadX;
          // Not every face carries traffic, lanes sit at varied positions, and some faces run one way only
          float faceHash = fract(sin(faceId * 17.31 + vPhase * 43.7) * 43758.5453);
          float hasLanes = step(0.35, faceHash);
          float laneX = 0.3 + 0.4 * fract(faceHash * 7.13);
          float upOn = step(0.15, fract(faceHash * 13.7));
          float downOn = step(0.15, fract(faceHash * 29.3));
          float laneUp = (1.0 - smoothstep(laneW - spreadX * 0.3, laneW + edgeX, abs(vUv.x - (laneX - 0.015)))) * clamp(laneW / aaX, 0.0, 1.0) * hasLanes * upOn;
          float laneDown = (1.0 - smoothstep(laneW - spreadX * 0.3, laneW + edgeX, abs(vUv.x - (laneX + 0.015)))) * clamp(laneW / aaX, 0.0, 1.0) * hasLanes * downOn;
          // Each lane overlays three streams at different speeds; each stream places lights at random
          // offsets, gaps and sizes within cells, so traffic bunches and spreads like real flow
          float upLight = 0.0;
          float downLight = 0.0;
          for (int k = 0; k < 3; k++) {
            float fk = float(k);
            float cellLen = 2.5 + fk * 1.5;
            float spd = (3.5 + fk * 3.2) * (0.8 + 0.4 * ph);
            for (int dirI = 0; dirI < 2; dirI++) {
              float sgn = dirI == 0 ? -1.0 : 1.0;
              float sPos = vObjPos.y + sgn * uTime * spd + ph * 37.0 + fk * 11.0 + float(dirI) * 53.0;
              float cell = floor(sPos / cellLen);
              float r1 = fract(sin(cell * 12.9898 + fk * 78.233 + float(dirI) * 39.3 + ph * 17.0) * 43758.5453);
              float r2 = fract(r1 * 7.13 + 0.31);
              float present = step(0.45, r1);
              float size = 0.12 + 0.22 * r2;
              float center = (0.2 + 0.6 * fract(r1 * 3.7)) * cellLen;
              float d = abs(sPos - cell * cellLen - center);
              float l = present * (1.0 - smoothstep(size - spreadY * 0.2, size + aaY + spreadY, d)) * (0.6 + 0.4 * r2);
              if (dirI == 0) upLight += l; else downLight += l;
            }
          }
          upLight = min(upLight, 1.0);
          downLight = min(downLight, 1.0);
          // Thinner than a pixel, the lights blur into a steady glowing line instead of crawling
          float dash = clamp(aaY / 0.35, 0.0, 1.0);
          // Spread light is dimmer per pixel
          float spreadDim = 1.0 / (1.0 + fogDepth * 2.5);
          upLight = mix(upLight, 0.12, dash);
          downLight = mix(downLight, 0.12, dash);
          float laneSpan = smoothstep(0.95, 0.9, vHeightNorm);
          laneGlow = (vec3(3.2, 2.8, 2.1) * laneUp * upLight + vec3(3.4, 0.45, 0.2) * laneDown * downLight) * laneSpan * sideFace * uWindowGlow * spreadDim;
        }

        // Crisp aviation/citadel summit beacon (only on intact lit spires, never in dark ruins)
        if (!isRuin && uWindowGlow > 0.05) {
          float blink = 0.45 + 0.55 * smoothstep(0.35, 0.92, sin(uTime * 2.4 + vPhase));
          float tip = smoothstep(0.95, 0.992, vHeightNorm);
          col += mix(uAccentHot, uSunCol, 0.35) * tip * blink * (0.55 + 0.85 * uWindowGlow);
        }

        // Aerial perspective haze into the distant horizon
        float dist = length(vWorldPos.xz - cameraPosition.xz);
        float fog = smoothstep(130.0, 500.0, dist);
        // Haze takes the sky's colour along this view ray, so tall towers don't glow horizon-tan against a dark upper sky
        vec3 rdF = normalize(vWorldPos - cameraPosition);
        vec3 hazeCol = mix(uSkyHorizon, uSkyZenith, pow(clamp(rdF.y * 1.9, 0.0, 1.0), 0.56));
        hazeCol += uSunCol * 0.12 * pow(max(dot(rdF, uSunDir), 0.0), 8.0);
        // Distant towers keep a little form in the haze: a sunlit side and a soft rim against the sky
        float hazeShade = mix(0.82, 1.18, max(dot(baseN, uSunDir), 0.0)) * (1.0 + 0.25 * pow(1.0 - max(dot(baseN, V), 0.0), 3.0));
        col = mix(col, hazeCol * mix(1.0, hazeShade, vFarHaze), max(fog * 0.92, 1.0 - vFarHaze));
        // Traffic lights glow through the mist and haze instead of being washed out with the tower
        vec3 lanes = laneGlow * 1.8 * (1.0 - fog * 0.6) * vFarHaze;

        vec3 premul = col * a + lanes * lightT * vFarAlpha;
        vec3 ownPremul = (col * cloudT + inC + lanes * lightT) * vFarAlpha;
        premul = mix(ownPremul, premul, skyHasSea);
        float outA = mix(vFarAlpha, a, skyHasSea);
        gl_FragColor = vec4(premul / max(outA, 1e-3), outA);
      }
    `,
  });

  const plazaSeed = Math.random() * 100;
  const plazaBlock = (z) => {
    const h = Math.sin(Math.floor(z / 90) * 12.9898 + plazaSeed) * 43758.5453;
    return h - Math.floor(h) >= 0.62;
  };
  const archCounts = [40, 40, 40, 40, 22, 18];
  const bridgePairs = []; // exact matched (Tower A <-> Tower B) endpoints so every arch is 100% welded to two towers!

  for (let a = 0; a < 6; a++) {
    const perArch = archCounts[a];
    const geo = buildSpireArchetype(a);
    const mesh = new InstancedMesh(geo, spireMat, perArch);
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;

    const sPos = new Float32Array(perArch * 4);
    const sDim = new Float32Array(perArch * 4);
    const sRot = new Float32Array(perArch * 3);
    const sPlaza = new Float32Array(perArch);

    // Reserve first 12 slots of Archetype 0 (6 cross-corridor pairs) and first 8 slots of Archetype 3 (4 flanking/cross pairs)
    // as exact paired anchor towers for the arched skybridges
    const pairedSlots = a === 0 ? 12 : (a === 3 ? 8 : (a === 1 ? 20 : 0));

    for (let i = 0; i < perArch; i++) {
      const gIdx = a * 40 + i;
      const baseY = -28.0;
      const phase = Math.random() * 6.2831;
      let x, z, w, h, d, style, yaw, lean;

      if (a === 1 && i < pairedSlots) {
        // Side bridges: pairs of towers out on the flanks, spanned across x like the corridor bridges
        const pairIdx = Math.floor(i / 2);
        const isSecond = i % 2 === 1;
        const side = pairIdx % 2 === 0 ? -1 : 1;
        if (!isSecond) {
          w = 6.5 + Math.random() * 3.5;
          h = 70.0 + Math.random() * 50.0;
          d = w * 1.05;
          x = side * (62.0 + Math.random() * 30.0);
          z = -500 + (pairIdx / 10) * 520 + 26 + (Math.random() - 0.5) * 20;
          bridgePairs.push({ xA: x, zA: z, wA: w, hA: h, xB: 0, zB: z, wB: w, hB: h, isCross: false, globalPair: 10 + pairIdx });
        } else {
          const rec = bridgePairs[bridgePairs.length - 1];
          w = 6.5 + Math.random() * 3.5;
          h = 70.0 + Math.random() * 50.0;
          d = w * 1.05;
          x = rec.xA + Math.sign(rec.xA) * (32.0 + Math.random() * 22.0);
          z = rec.zA;
          rec.xB = x; rec.zB = z; rec.wB = w; rec.hB = h;
        }
        style = Math.random();
        yaw = 0.0;
        lean = 0.0;
      } else if (i < pairedSlots) {
        const pairIdx = Math.floor(i / 2);
        const isSecond = (i % 2 === 1);
        const totalPairs = 10;
        const globalPair = (a === 0 ? 0 : 6) + pairIdx;
        const pairZ = -485 + (globalPair / totalPairs) * 490;
        const isCross = (globalPair % 3 !== 2); // 7 cross-corridor arches + 3 same-side flanking arches

        if (!isSecond) {
          w = 7.5 + (globalPair % 3) * 2.2;
          h = 72.0 + (globalPair % 4) * 14.0;
          d = w * 1.05;
          x = isCross ? -(32.0 + (globalPair % 3) * 8.0) : (globalPair % 2 === 0 ? 1 : -1) * 34.0;
          z = pairZ;
          // Stash Tower A for its partner
          bridgePairs.push({
            xA: x, zA: z, wA: w, hA: h,
            xB: 0, zB: z, wB: w, hB: h,
            isCross, globalPair,
          });
        } else {
          const rec = bridgePairs[bridgePairs.length - 1];
          w = 7.5 + ((globalPair + 1) % 3) * 2.2;
          h = 72.0 + ((globalPair + 2) % 4) * 14.0;
          d = w * 1.05;
          x = rec.isCross ? (32.0 + ((globalPair + 1) % 3) * 8.0) : rec.xA + Math.sign(rec.xA) * (34.0 + (globalPair % 3) * 9.0);
          z = rec.zA + (rec.isCross ? 0.0 : 8.0);
          rec.xB = x; rec.zB = z; rec.wB = w; rec.hB = h;
        }
        style = (globalPair * 0.37) % 1.0;
        yaw = 0.0;
        lean = 0.0; // upright anchor towers so bridge joints are rock-solid
      } else {
        const side = gIdx % 2 === 0 ? 1 : -1;
        z = -520 + ((gIdx * 0.618034) % 1) * 548 + (Math.random() - 0.5) * 16;
        const hero = a >= 4 || (a !== 2 && Math.random() < 0.12);
        // Hero towers stand back from the flight path so they frame the view instead of walling it off
        x = side * (hero ? 85.0 + Math.random() * 90.0 : 30.0 + Math.pow(Math.random(), 0.82) * 148.0);
        w = a === 2 ? (5.5 + Math.random() * 11.0) : a >= 4 ? (11.0 + Math.random() * 6.0) : hero ? (18.0 + Math.random() * 10.0) : (3.5 + Math.pow(Math.random(), 1.8) * 11.0);
        h = a === 2 ? (34.0 + Math.random() * 58.0) : hero ? (130.0 + Math.random() * 60.0) : (40.0 + Math.pow(Math.random(), 1.25) * 90.0);
        d = w * (0.78 + Math.random() * 0.45);
        style = Math.random();
        yaw = Math.floor(Math.random() * 4) * (Math.PI * 0.5) + (Math.random() - 0.5) * 0.22;
        lean = (Math.random() - 0.5) * 0.24;
      }

      sPos[i * 4] = x; sPos[i * 4 + 1] = baseY; sPos[i * 4 + 2] = z; sPos[i * 4 + 3] = i < pairedSlots ? -phase - 0.01 : phase;
      sDim[i * 4] = w; sDim[i * 4 + 1] = h; sDim[i * 4 + 2] = d; sDim[i * 4 + 3] = style;
      sRot[i * 3] = yaw; sRot[i * 3 + 1] = lean; sRot[i * 3 + 2] = a;
      // Plazas: some 90-unit blocks of the route push free-standing towers back (bridge anchors never move)
      sPlaza[i] = i >= pairedSlots && plazaBlock(z) ? 34.0 : 0.0;

      if (a !== 2 && i < 20) {
        haloRecords.push({ x, y: baseY + h * 0.96, z, size: 7.5 + Math.random() * 6.5, phase });
      }

      dummy.position.set(0, 0, 0); dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    }
    for (let i = 0; i < perArch; i++) {
      towerRecords.push({ x: sPos[i * 4], z: sPos[i * 4 + 2], plaza: sPlaza[i], w: sDim[i * 4], h: sDim[i * 4 + 1], lean: sRot[i * 3 + 1], ruin: a === 2 });
    }
    geo.setAttribute("aSpirePos", new InstancedBufferAttribute(sPos, 4));
    geo.setAttribute("aSpireDim", new InstancedBufferAttribute(sDim, 4));
    geo.setAttribute("aSpireRot", new InstancedBufferAttribute(sRot, 3));
    geo.setAttribute("aPlaza", new InstancedBufferAttribute(sPlaza, 1));
    spireGroup.add(mesh);
  }
  scene.add(spireGroup);
  spireMat.uniforms.uCloudDrift = skyMat.uniforms.uCloudDrift;
  // Top-down shadow map of the cloud sea ahead of the camera, rebuilt every frame from the tower volumes
  const SHADOW_RES = 512;
  const shadowMapRT = new WebGLRenderTarget(SHADOW_RES, SHADOW_RES, { type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter, depthBuffer: false });
  const shadowRect = new Vector4();
  const shadowMapMat = new ShaderMaterial({
    uniforms: {
      uTowerA: { value: towerTexA },
      uTowerB: { value: towerTexB },
      uTowerCount: { value: 0 },
      uRect: { value: shadowRect },
      uSunDir: skyMat.uniforms.uSunDir,
      uCloudY: skyMat.uniforms.uCloudY,
    },
    vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: /* glsl */ `
      uniform vec4 uRect;
      uniform vec3 uSunDir;
      uniform float uCloudY;
      varying vec2 vUv;
      ${TOWER_SHADOW_HEIGHT_GLSL}
      void main() {
        vec2 xz = vec2(uRect.x + vUv.x / uRect.z, uRect.y - vUv.y * vUv.y / uRect.w);
        gl_FragColor = vec4(towerShadowHeight(xz, uSunDir), 0.0, 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
  });
  const shadowMapScene = new Scene();
  const shadowMapQuad = new Mesh(new PlaneGeometry(2, 2), shadowMapMat);
  shadowMapQuad.frustumCulled = false;
  shadowMapScene.add(shadowMapQuad);
  const shadowMapCam = new PerspectiveCamera();

  // Light shafts: sunlit haze between the camera and whatever the view ray hits, dark where towers shade it
  const shaftMat = new ShaderMaterial({
    uniforms: {
      ...depthLayerUniforms,
      uShadowMap: { value: shadowMapRT.texture },
      uShadowRect: { value: shadowRect },
      uSunDir: skyMat.uniforms.uSunDir,
      uSunCol: skyMat.uniforms.uSunCol,
      uCloudY: skyMat.uniforms.uCloudY,
      uShafts: { value: 1.0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSunDir;
      uniform vec3 uSunCol;
      uniform float uCloudY;
      uniform float uShafts;
      varying vec3 vWorldPos;
      ${SHADOW_MAP_GLSL}
      ${sceneDistanceGLSL}
      void main() {
        vec3 rd = normalize(vWorldPos - cameraPosition);
        float tMax = min(sceneDistance(rd), 420.0);
        float yTop = uCloudY + 12.0;
        if (rd.y < -1e-3) tMax = min(tMax, (yTop - cameraPosition.y) / rd.y);
        const int STEPS = 24;
        float dt = tMax / float(STEPS);
        float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
        float lit = 0.0;
        for (int i = 0; i < STEPS; i++) {
          vec3 p = cameraPosition + rd * ((float(i) + jitter) * dt);
          // Haze thickens toward the cloud sea
          float dens = exp(-max(p.y - yTop, 0.0) / 45.0) * smoothstep(25.0, 110.0, (float(i) + jitter) * dt);
          lit += towerLight(p) * dens * dt;
        }
        float mu = dot(rd, uSunDir);
        float g = 0.72;
        float phase = (1.0 - g * g) / pow(max(1.0 + g * g - 2.0 * g * mu, 1e-3), 1.5) * 0.08;
        vec3 col = uSunCol * lit * 0.003 * (phase + 0.015) * uShafts;
        col = col / (1.0 + dot(col, vec3(0.3, 0.5, 0.2)) * 0.8);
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
  Object.assign(skyMat.uniforms, {
    uShadowMap: { value: shadowMapRT.texture },
    uShadowRect: { value: shadowRect },
  });

  // Same placement as the tower vertex shader: wrap, spread, corridor clearance, lean
  function updateTowerShadows(renderer, travelZ, camPos, portalPos) {
    const camX = camPos.x;
    const spread = spireMat.uniforms.uSpireSpread.value;
    const hScale = spireMat.uniforms.uSpireHeight.value;
    const ruinMix = spireMat.uniforms.uRuinMix.value;
    let n = 0;
    for (const t of towerRecords) {
      if (n >= TOWER_SLOTS) break;
      const z = ((t.z + travelZ + 520) % 548 + 548) % 548 - 520;
      let x = t.x * spread;
      const tLine = Math.min(Math.max(-z / Math.max(-portalPos.z, 40), 0), 1);
      const corridorX = camX + (portalPos.x - camX) * tLine;
      const minX = 24 + t.w * 0.85 + t.plaza;
      if (Math.abs(x - corridorX) < minX) x = corridorX + (x >= corridorX ? 1 : -1) * minX;
      const lean = t.lean * (t.ruin ? 0.45 + 0.85 * ruinMix : 0.15 * ruinMix);
      const k = n * 4;
      towerDataA[k] = x;
      towerDataA[k + 1] = z;
      towerDataA[k + 2] = t.w * 0.5;
      towerDataA[k + 3] = -28 + t.h * hScale;
      towerDataB[k] = -Math.tan(lean);
      const f = Math.min(Math.max((z + 518) / 118, 0), 1);
      towerDataB[k + 1] = f * f * (3 - 2 * f);
      n++;
    }
    towerTexA.needsUpdate = true;
    towerTexB.needsUpdate = true;
    shadowMapMat.uniforms.uTowerCount.value = n;
    // 500 x 560 units: from just behind the camera to the far end of the cloud sea
    shadowRect.set(camPos.x - 250, camPos.z + 30, 1 / 500, 1 / 560);
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(shadowMapRT);
    renderer.render(shadowMapScene, shadowMapCam);
    renderer.setRenderTarget(prev);
  }

  // 4. Tower-to-Tower Lit Arched Sky-Spans (mathematically welded between exact Tower A & Tower B centers!) + Volumetric Glow Halos
  const bridgeCount = bridgePairs.length;
  const bridgeGeo = new BoxGeometry(1, 1, 1, 24, 3, 2);
  const bp = bridgeGeo.attributes.position;
  for (let v = 0; v < bp.count; v++) {
    let x = bp.getX(v), y = bp.getY(v), z = bp.getZ(v);
    // Arch curve rises smoothly from 0 at both tower sockets (x = ±0.5) to crown at x = 0
    const arch = Math.cos(x * Math.PI);
    const thickScale = 1.45 - 0.55 * arch;
    y = y * thickScale + arch * 3.8;
    bp.setXYZ(v, x, y, z);
  }
  bridgeGeo.computeVertexNormals();
  const bridgeMesh = new InstancedMesh(bridgeGeo, null, bridgeCount);
  bridgeMesh.frustumCulled = false;
  bridgeMesh.renderOrder = 2;

  const bEndA = new Float32Array(bridgeCount * 4); // xA, zA, wA, attachH (height above -28)
  const bEndB = new Float32Array(bridgeCount * 4); // xB, zB, wB, thickY
  const bridgeHaloRecs = [];
  for (let i = 0; i < bridgeCount; i++) {
    const p = bridgePairs[i];
    const minH = Math.min(p.hA, p.hB);
    // Attach securely into the mid-upper solid shaft of both towers (well below their crowns!)
    const attachH = minH * (p.globalPair >= 10 ? 0.32 + Math.random() * 0.4 : 0.48 + (i % 3) * 0.08);
    const thickY = 1.65 + (i % 2) * 0.55;
    bEndA[i * 4] = p.xA; bEndA[i * 4 + 1] = p.zA; bEndA[i * 4 + 2] = p.wA; bEndA[i * 4 + 3] = attachH;
    bEndB[i * 4] = p.xB; bEndB[i * 4 + 1] = p.zB; bEndB[i * 4 + 2] = p.wB; bEndB[i * 4 + 3] = thickY;
    dummy.position.set(0, 0, 0); dummy.updateMatrix();
    bridgeMesh.setMatrixAt(i, dummy.matrix);

    // 7 volumetric light-scatter halos spaced right along each arched span (lights up surrounding air & cloud mist!)
    for (let k = 0; k < 7; k++) {
      const t = (k + 0.5) / 7.0; // 0..1 along span
      bridgeHaloRecs.push({ p, attachH, thickY, t, seed: i * 11.3 + k * 2.1 });
    }
  }
  bridgeGeo.setAttribute("aEndA", new InstancedBufferAttribute(bEndA, 4));
  bridgeGeo.setAttribute("aEndB", new InstancedBufferAttribute(bEndB, 4));

  const podsPerBridge = 4;
  const podCount = bridgeCount * podsPerBridge;
  const podGeo = new BoxGeometry(1, 1, 1);
  const pEndA = new Float32Array(podCount * 4);
  const pEndB = new Float32Array(podCount * 4);
  const pRun = new Float32Array(podCount * 2); // phase, direction
  for (let i = 0; i < podCount; i++) {
    const br = Math.floor(i / podsPerBridge);
    for (let k = 0; k < 4; k++) {
      pEndA[i * 4 + k] = bEndA[br * 4 + k];
      pEndB[i * 4 + k] = bEndB[br * 4 + k];
    }
    pRun[i * 2] = (i % podsPerBridge) / podsPerBridge + Math.random() * 0.15;
    pRun[i * 2 + 1] = i % 2 === 0 ? 1 : -1;
  }
  podGeo.setAttribute("aEndA", new InstancedBufferAttribute(pEndA, 4));
  podGeo.setAttribute("aEndB", new InstancedBufferAttribute(pEndB, 4));
  podGeo.setAttribute("aRun", new InstancedBufferAttribute(pRun, 2));

  const bridgeMat = new ShaderMaterial({
    transparent: false,
    side: DoubleSide,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uSpireSpread: { value: 1.0 },
      uSpireHeight: { value: 1.18 },
      uSunDir: { value: new Vector3(0.34, 0.16, -0.93).normalize() },
      uSunCol: { value: new Color(2.55, 1.48, 0.72) },
      uSkyHorizon: { value: new Color(0.76, 0.48, 0.30) },
      uCloudDark: { value: new Color(0.16, 0.21, 0.34) },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSecondary: { value: new Color(0.22, 0.72, 0.98) },
      uWindowGlow: { value: 0.85 },
      uRuinMix: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aEndA; // xA, zA, wA, attachH
      attribute vec4 aEndB; // xB, zB, wB, thickY
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uSpireSpread;
      uniform float uSpireHeight;
      uniform float uRuinMix;
      varying vec3 vNormal;
      varying float vSpanX;
      flat varying vec2 vGap;
      varying vec3 vWorldPos;
      varying vec2 vUv;
      varying float vDist;
      varying float vFarAlpha;

      // Exact same tower anchor transform as spireMat so both bridge sockets stay 100% locked inside Tower A & Tower B!
      vec3 towerAnchor(float rawX, float rawZ, float w, float attachH) {
        float z = mod(rawZ + uTravelZ + 520.0, 548.0) - 520.0;
        float x = rawX * uSpireSpread;
        float tLine = clamp(-z / max(-uPortalPos.z, 40.0), 0.0, 1.0);
        float corridorX = mix(cameraPosition.x, uPortalPos.x, tLine);
        float minX = 24.0 + w * 0.85;
        if (abs(x - corridorX) < minX) {
          x = corridorX + (x >= corridorX ? 1.0 : -1.0) * minX;
        }
        return vec3(x, -28.0 + attachH * uSpireHeight, z);
      }

      void main() {
        vec3 pA = towerAnchor(aEndA.x, aEndA.y, aEndA.z, aEndA.w);
        vec3 pB = towerAnchor(aEndB.x, aEndB.y, aEndB.z, aEndA.w);
        // Handle wraparound seam cleanly if A & B split across the Z modulo boundary
        if (abs(pA.z - pB.z) > 120.0) {
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        vFarAlpha = smoothstep(-518.0, -400.0, min(pA.z, pB.z));
        vec3 mid = (pA + pB) * 0.5;
        vec3 spanVec = pB - pA;
        float spanLen = length(spanVec);
        vec3 dir = spanVec / max(spanLen, 0.001);
        vec3 up = vec3(0.0, 1.0, 0.0);
        vec3 side = normalize(cross(dir, up));

        // In a ruined city most spans have collapsed in the middle; the broken halves sag toward the gap
        float h = fract(sin(aEndA.x * 12.9898 + aEndA.y * 78.233) * 43758.5453);
        float broken = step(0.5, uRuinMix) * step(0.25, h);
        // Off-centre: the gap sits between 0.12 and 0.3 from the middle, on either side
        float gapC = (fract(h * 7.31) < 0.5 ? -1.0 : 1.0) * (0.12 + 0.18 * fract(h * 5.17));
        // Both stubs stay at least 15% of the span, so no fragment is left hanging by a tower
        float gapW = min(0.06 + 0.12 * fract(h * 3.7), 0.35 - abs(gapC));
        vGap = vec2(gapC, gapW * broken);
        vSpanX = position.x;
        vec3 wp = mid
                + dir * (position.x * spanLen)
                + up * (position.y * aEndB.w)
                + side * (position.z * aEndB.w * 1.45);
        vNormal = normalize(dir * normal.x + up * normal.y + side * normal.z);
        vWorldPos = wp;
        vUv = uv;
        vDist = length(wp.xz - cameraPosition.xz);
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uSunDir;
      uniform vec3 uSunCol;
      uniform vec3 uSkyHorizon;
      uniform vec3 uCloudDark;
      uniform vec3 uAccent;
      uniform vec3 uSecondary;
      uniform float uWindowGlow;
      varying vec3 vNormal;
      varying vec3 vWorldPos;
      varying vec2 vUv;
      varying float vDist;
      varying float vFarAlpha;
      varying float vSpanX;
      flat varying vec2 vGap;
      void main() {
        // Jagged break: the gap edge wanders with height and depth across the span
        float jag = fract(sin(floor(vUv.y * 6.0) * 17.3 + floor(vWorldPos.y * 1.7) * 3.1) * 4375.85) * 0.05;
        if (vGap.y > 0.0 && abs(vSpanX - vGap.x) < vGap.y + jag) discard;
        if (vFarAlpha < 0.995) {
          float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          if (vFarAlpha <= ign) discard;
        }
        vec3 N = normalize(vNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);
        float ndl = max(dot(N, uSunDir), 0.0);
        float fres = pow(1.0 - max(dot(N, V), 0.0), 3.0);
        // Sunlit stone/titanium hull + warm cloud-sea upward bounce GI so spans sit naturally in the golden sky!
        vec3 amb = mix(uSkyHorizon * 0.62, uCloudDark * 0.85 + uSkyHorizon * 0.32, clamp(N.y * 0.5 + 0.5, 0.0, 1.0));
        vec3 col = vec3(0.11, 0.12, 0.14) * (amb + uSunCol * 0.78 * ndl) + uSkyHorizon * fres * 0.26;
        // Crisp HDR glowing transit windows & luminous underside guide rail
        float dash = smoothstep(0.62, 0.88, sin(vUv.x * 84.0)) * smoothstep(0.18, 0.04, abs(vUv.y - 0.54));
        float rail = smoothstep(0.09, 0.02, abs(vUv.y - 0.18));
        float pulse = 0.78 + 0.22 * sin(vUv.x * 16.0 - uTime * 2.8);
        vec3 litCol = mix(uAccent, uSecondary, 0.35);
        col += litCol * (dash * 2.4 * pulse + rail * 1.15) * uWindowGlow * 1.2;
        float fog = smoothstep(105.0, 470.0, vDist);
        col = mix(col, uSkyHorizon, fog);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  bridgeMesh.material = bridgeMat;
  scene.add(bridgeMesh);

  // Pods share the bridge's anchor transform and ride its crown, rising and falling with the arch
  const bridgeVS = bridgeMat.vertexShader;
  const anchorFn = bridgeVS.slice(bridgeVS.indexOf("vec3 towerAnchor("), bridgeVS.indexOf("void main() {"));
  const podMat = new ShaderMaterial({
    uniforms: {
      uTime: bridgeMat.uniforms.uTime,
      uTravelZ: bridgeMat.uniforms.uTravelZ,
      uPortalPos: bridgeMat.uniforms.uPortalPos,
      uSpireSpread: bridgeMat.uniforms.uSpireSpread,
      uSpireHeight: bridgeMat.uniforms.uSpireHeight,
      uWindowGlow: bridgeMat.uniforms.uWindowGlow,
      uSkyHorizon: bridgeMat.uniforms.uSkyHorizon,
    },
    vertexShader: /* glsl */ `
      attribute vec4 aEndA;
      attribute vec4 aEndB;
      attribute vec2 aRun;
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uSpireSpread;
      uniform float uSpireHeight;
      varying vec3 vLocal;
      varying float vFade;
      varying float vDist;
      ${anchorFn}
      void main() {
        vec3 pA = towerAnchor(aEndA.x, aEndA.y, aEndA.z, aEndA.w);
        vec3 pB = towerAnchor(aEndB.x, aEndB.y, aEndB.z, aEndA.w);
        if (abs(pA.z - pB.z) > 120.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
        vec3 spanVec = pB - pA;
        float spanLen = length(spanVec);
        vec3 dir = spanVec / max(spanLen, 0.001);
        vec3 up = vec3(0.0, 1.0, 0.0);
        vec3 side = normalize(cross(dir, up));
        // Ease in and out at the towers, like a shuttle docking at each end
        float run = fract(uTime * 9.0 / max(spanLen, 10.0) * 0.5 + aRun.x);
        float sweep = 0.5 - 0.5 * cos(run * 6.2831853);
        float u = mix(-0.42, 0.42, aRun.y > 0.0 ? sweep : 1.0 - sweep);
        float thick = aEndB.w;
        float archY = cos(u * 3.14159265) * 3.8 * thick + thick * (1.45 - 0.55 * cos(u * 3.14159265)) * 0.5 + 0.55;
        vec3 center = (pA + pB) * 0.5 + dir * (u * spanLen) + up * archY;
        float slope = -sin(u * 3.14159265) * 3.14159265 * 3.8 * thick / spanLen;
        vec3 fwd = normalize(dir + up * slope);
        vec3 upL = normalize(cross(side, fwd));
        vec3 wp = center + fwd * (position.x * 3.0) + upL * (position.y * 0.9) + side * (position.z * 1.1);
        vLocal = position;
        vFade = smoothstep(-518.0, -400.0, min(pA.z, pB.z));
        vDist = length(wp.xz - cameraPosition.xz);
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uWindowGlow;
      uniform vec3 uSkyHorizon;
      varying vec3 vLocal;
      varying float vFade;
      varying float vDist;
      void main() {
        // Dark hull with a band of lit cabin windows and warm lamps at both ends
        float band = 1.0 - smoothstep(0.1, 0.16, abs(vLocal.y));
        float ends = smoothstep(0.42, 0.48, abs(vLocal.x));
        vec3 col = vec3(0.03, 0.03, 0.035) + vec3(2.2, 1.6, 0.9) * band * 0.9 + vec3(2.8, 2.2, 1.4) * ends;
        col *= mix(0.15, 1.0, clamp(uWindowGlow, 0.0, 1.0));
        // Same haze as the bridges they ride on
        float podFog = smoothstep(105.0, 470.0, vDist);
        col = mix(col, uSkyHorizon, podFog * 0.6) * (1.0 + 0.8 * (1.0 - podFog));
        gl_FragColor = vec4(col * vFade, 1.0);
      }
    `,
  });
  const podMesh = new InstancedMesh(podGeo, podMat, podCount);
  podMesh.frustumCulled = false;
  podMesh.renderOrder = 2;
  for (let i = 0; i < podCount; i++) podMesh.setMatrixAt(i, dummy.matrix);
  scene.add(podMesh);

  // 4b. Volumetric Glow Halos along each arched sky-span (blooming light-scatter into the air & clouds below!)
  const bHaloGeo = new PlaneGeometry(1, 1);
  const bHaloMesh = new InstancedMesh(bHaloGeo, null, bridgeHaloRecs.length);
  bHaloMesh.frustumCulled = false;
  bHaloMesh.renderOrder = 3;
  const bhA = new Float32Array(bridgeHaloRecs.length * 4);
  const bhB = new Float32Array(bridgeHaloRecs.length * 4);
  const bhMeta = new Float32Array(bridgeHaloRecs.length * 3); // tAlong, seed, thickY
  for (let i = 0; i < bridgeHaloRecs.length; i++) {
    const r = bridgeHaloRecs[i];
    bhA[i * 4] = r.p.xA; bhA[i * 4 + 1] = r.p.zA; bhA[i * 4 + 2] = r.p.wA; bhA[i * 4 + 3] = r.attachH;
    bhB[i * 4] = r.p.xB; bhB[i * 4 + 1] = r.p.zB; bhB[i * 4 + 2] = r.p.wB; bhB[i * 4 + 3] = r.thickY;
    bhMeta[i * 3] = r.t; bhMeta[i * 3 + 1] = r.seed; bhMeta[i * 3 + 2] = r.thickY;
    dummy.position.set(0, 0, 0); dummy.updateMatrix();
    bHaloMesh.setMatrixAt(i, dummy.matrix);
  }
  bHaloGeo.setAttribute("aEndA", new InstancedBufferAttribute(bhA, 4));
  bHaloGeo.setAttribute("aEndB", new InstancedBufferAttribute(bhB, 4));
  bHaloGeo.setAttribute("aBMeta", new InstancedBufferAttribute(bhMeta, 3));
  const bHaloMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uSpireSpread: { value: 1.0 },
      uSpireHeight: { value: 1.18 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSecondary: { value: new Color(0.22, 0.72, 0.98) },
      uWindowGlow: { value: 0.85 },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aEndA;
      attribute vec4 aEndB;
      attribute vec3 aBMeta;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uSpireSpread;
      uniform float uSpireHeight;
      varying vec2 vUv;
      varying float vFade;
      varying float vSeed;

      vec3 towerAnchor(float rawX, float rawZ, float w, float attachH) {
        float z = mod(rawZ + uTravelZ + 520.0, 548.0) - 520.0;
        float x = rawX * uSpireSpread;
        float tLine = clamp(-z / max(-uPortalPos.z, 40.0), 0.0, 1.0);
        float corridorX = mix(cameraPosition.x, uPortalPos.x, tLine);
        float minX = 24.0 + w * 0.85;
        if (abs(x - corridorX) < minX) {
          x = corridorX + (x >= corridorX ? 1.0 : -1.0) * minX;
        }
        return vec3(x, -28.0 + attachH * uSpireHeight, z);
      }

      void main() {
        vUv = uv;
        vSeed = aBMeta.y;
        vec3 pA = towerAnchor(aEndA.x, aEndA.y, aEndA.z, aEndA.w);
        vec3 pB = towerAnchor(aEndB.x, aEndB.y, aEndB.z, aEndA.w);
        if (abs(pA.z - pB.z) > 120.0) {
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        float t = aBMeta.x;
        float arch = cos((t - 0.5) * 3.14159);
        float farAppear = smoothstep(-420.0, -300.0, min(pA.z, pB.z));
        vec3 center = mix(pA, pB, t) + vec3(0.0, arch * 3.8 * aEndB.w, 0.0);
        vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
        vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
        // Large soft volumetric scatter envelope so the bridge lights illuminate the surrounding mist & clouds!
        float sz = 18.0 + 8.0 * arch;
        vec3 wp = center + (camRight * position.x + camUp * position.y) * sz;
        vFade = farAppear * (1.0 - smoothstep(-14.0, 12.0, center.z));
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uAccent;
      uniform vec3 uSecondary;
      uniform float uWindowGlow;
      varying vec2 vUv;
      varying float vFade;
      varying float vSeed;
      void main() {
        vec2 p = vUv * 2.0 - 1.0;
        float r2 = dot(p, p);
        if (r2 > 1.0) discard;
        // Wide soft atmospheric scatter + tighter inner light core
        float wideScatter = exp(-r2 * 2.8) * 0.34;
        float core = exp(-r2 * 14.0) * 0.48;
        float pulse = 0.78 + 0.22 * sin(uTime * 2.4 + vSeed);
        vec3 litCol = mix(uAccent, uSecondary, 0.35);
        gl_FragColor = vec4(litCol * (wideScatter + core) * smoothstep(1.0, 0.15, r2) * pulse * vFade * min(uWindowGlow, 1.0) * 0.35, 1.0);
      }
    `,
  });
  bHaloMesh.material = bHaloMat;
  scene.add(bHaloMesh);

  // 5. Companion Volumetric Summit Beacon Halos
  const haloGeo = new PlaneGeometry(1, 1);
  const haloMesh = new InstancedMesh(haloGeo, null, haloRecords.length);
  haloMesh.frustumCulled = false;
  haloMesh.renderOrder = 3;
  const hPos = new Float32Array(haloRecords.length * 4);
  const hMeta = new Float32Array(haloRecords.length * 2);
  for (let i = 0; i < haloRecords.length; i++) {
    const r = haloRecords[i];
    hPos[i * 4] = r.x; hPos[i * 4 + 1] = r.y; hPos[i * 4 + 2] = r.z; hPos[i * 4 + 3] = r.size;
    hMeta[i * 2] = r.phase; hMeta[i * 2 + 1] = 1.0;
    dummy.position.set(0, 0, 0); dummy.updateMatrix();
    haloMesh.setMatrixAt(i, dummy.matrix);
  }
  haloGeo.setAttribute("aHPos", new InstancedBufferAttribute(hPos, 4));
  haloGeo.setAttribute("aHMeta", new InstancedBufferAttribute(hMeta, 2));
  const haloMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uSpireSpread: { value: 1.0 },
      uSpireHeight: { value: 1.18 },
      uAccentHot: { value: new Color(1.95, 1.55, 1.0) },
      uWindowGlow: { value: 0.85 },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aHPos;
      attribute vec2 aHMeta;
      uniform float uTravelZ;
      uniform float uSpireSpread;
      uniform float uSpireHeight;
      varying vec2 vUv;
      varying float vFade;
      varying float vPhase;
      void main() {
        vUv = uv;
        vPhase = aHMeta.x;
        float z = mod(aHPos.z + uTravelZ + 520.0, 548.0) - 520.0;
        float appear = smoothstep(-420.0, -300.0, z) * (1.0 - smoothstep(-15.0, 12.0, z));
        float hY = -28.0 + (aHPos.y + 28.0) * uSpireHeight;
        vec3 center = vec3(aHPos.x * uSpireSpread, hY, z);
        vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
        vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
        vec3 wp = center + (camRight * position.x + camUp * position.y) * aHPos.w;
        vFade = appear;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uAccentHot;
      uniform float uWindowGlow;
      varying vec2 vUv;
      varying float vFade;
      varying float vPhase;
      void main() {
        vec2 p = vUv * 2.0 - 1.0;
        float r2 = dot(p, p);
        if (r2 > 1.0) discard;
        float halo = (exp(-r2 * 4.5) * 0.45 + exp(-r2 * 16.0) * 0.55) * smoothstep(1.0, 0.2, r2);
        float blink = 0.45 + 0.55 * smoothstep(0.35, 0.92, sin(uTime * 2.4 + vPhase));
        gl_FragColor = vec4(uAccentHot * halo * blink * vFade * uWindowGlow * 0.52, 1.0);
      }
    `,
  });
  haloMesh.material = haloMat;
  scene.add(haloMesh);

  // 6. Wispy Foreground Cumulus Tendrils curling around flanking spire bases (keeps central 3D cloud-sea relief crisp!)
  const mistCount = 130;
  const mistGeo = new PlaneGeometry(1, 1);
  const mistMesh = new InstancedMesh(mistGeo, null, mistCount);
  mistMesh.frustumCulled = false;
  mistMesh.renderOrder = 3;
  const mPuff = new Float32Array(mistCount * 4); // x, hAboveCloud, z, size
  const mMeta = new Float32Array(mistCount * 3); // aspect, seed, rot
  for (let i = 0; i < mistCount; i++) {
    const bank = i % 14;
    const side = (bank % 2 === 0 ? -1 : 1);
    const nearPath = i % 3 === 0;
    const bx = side * (nearPath ? 6.0 + Math.random() * 20.0 : 24.0 + ((bank * 27.3) % 94.0));
    const bz = -480 + (i / mistCount) * 510 + (Math.random() - 0.5) * 28.0;
    mPuff[i * 4] = bx + (Math.random() - 0.5) * 24.0;
    mPuff[i * 4 + 1] = nearPath ? 1.0 + Math.random() * 5.0 : -3.0 + Math.random() * 11.0;
    mPuff[i * 4 + 2] = bz;
    mPuff[i * 4 + 3] = 22.0 + Math.random() * 32.0;
    mMeta[i * 3] = 1.65 + Math.random() * 0.85;
    mMeta[i * 3 + 1] = Math.random() * 100.0;
    mMeta[i * 3 + 2] = (Math.random() - 0.5) * 0.22;
    dummy.position.set(0, 0, 0); dummy.updateMatrix();
    mistMesh.setMatrixAt(i, dummy.matrix);
  }
  mistGeo.setAttribute("aMPuff", new InstancedBufferAttribute(mPuff, 4));
  mistGeo.setAttribute("aMMeta", new InstancedBufferAttribute(mMeta, 3));
  const mistMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uCloudY: { value: -12.5 },
      uMistDensity: { value: 1.0 },
      uSunDir: { value: new Vector3(0.34, 0.16, -0.93).normalize() },
      uSunCol: { value: new Color(2.55, 1.48, 0.72) },
      uSkyHorizon: { value: new Color(0.76, 0.48, 0.30) },
      uCloudDark: { value: new Color(0.16, 0.21, 0.34) },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSecondary: { value: new Color(0.22, 0.72, 0.98) },
      uArchesOn: { value: 1.0 },
      uWindowGlow: { value: 0.85 },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aMPuff;
      attribute vec3 aMMeta;
      uniform float uTime;
      uniform float uTravelZ;
      uniform float uCloudY;
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying float vSeed;
      varying float vFade;
      void main() {
        vUv = uv;
        vSeed = aMMeta.y;
        float z = mod(aMPuff.z + uTravelZ * 0.85 + 480.0, 520.0) - 480.0;
        float bx = aMPuff.x + sin(uTime * 0.08 + aMMeta.y) * 12.0;
        vec3 center = vec3(bx, uCloudY + aMPuff.y, z);
        float dist = length(center - cameraPosition);
        vFade = smoothstep(-480.0, -350.0, z) * smoothstep(16.0, 52.0, dist);
        vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
        vec3 wp = center + camRight * (position.x * aMPuff.w * aMMeta.x) + vec3(0.0, position.y * aMPuff.w * 0.52, 0.0);
        vWorldPos = wp;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform float uMistDensity;
      uniform vec3 uSunDir;
      uniform vec3 uSunCol;
      uniform vec3 uSkyHorizon;
      uniform vec3 uCloudDark;
      uniform vec3 uAccent;
      uniform vec3 uSecondary;
      uniform float uArchesOn;
      uniform float uWindowGlow;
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
        vec2 np = p * vec2(1.9, 1.5) + vec2(vSeed * 0.37 + uTime * 0.04, vSeed * 0.21);
        float n1 = fbm2(np);
        float n2 = fbm2(np * 2.3 + vec2(n1 * 1.4, -n1 * 1.1));
        float cloud = smoothstep(0.34, 0.86, n1 * 0.55 + n2 * 0.45) * smoothstep(1.0, 0.14, r2);
        float alpha = clamp(cloud * vFade * (0.35 + uMistDensity) * 0.12, 0.0, 0.2);
        if (alpha < 0.004) discard;
        vec3 rd = normalize(vWorldPos - cameraPosition);
        float sunFwd = pow(max(dot(rd, uSunDir), 0.0), 4.0);
        vec3 litTop = mix(uSkyHorizon * 0.6 + vec3(0.03), uSunCol * 0.45 + uSkyHorizon * 0.3, 0.35 + 0.55 * sunFwd);
        vec3 shadBot = mix(uCloudDark * 0.52, uSkyHorizon * 0.34, 0.35);
        vec3 col = mix(shadBot, litTop, clamp(vUv.y * 0.85 + (n2 - 0.38) * 0.5, 0.0, 1.0));

        // Glowing arched spans & flanking lit spires illuminate the swirling clouds/fog directly beneath them!
        vec3 glowHue = mix(uAccent, uSecondary, 0.35);
        // Periodic warm/cyan light pools under the 10 bridge Z-lanes (spacing ~49 units) + flanking spire corridor
        float bridgeLane = pow(max(cos((vWorldPos.z - uTravelZ) * (6.28318 / 49.0)), 0.0), 3.0);
        float corridorX = vWorldPos.x / 52.0;
        float corridorBand = exp(-corridorX * corridorX);
        float sf = (abs(vWorldPos.x) - 42.0) / 28.0;
        float spireFlank = exp(-(sf * sf));
        float topCatch = smoothstep(0.15, 0.95, vUv.y);
        float bridgeScatter = bridgeLane * corridorBand * uArchesOn * 0.85;
        float spireScatter = spireFlank * 0.35 * uWindowGlow;

        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
  mistMesh.material = mistMat;
  scene.add(mistMesh);

  const wind = createStreakField({
    count: 140,
    rMin: 4.0,
    rMax: 30,
    yOffset: 2.0,
    yScale: 0.55,
    baseLength: 4.0,
    baseWidth: 0.085,
    goldRatio: 0.65,
    speedScale: 1.2,
  });
  wind.mesh.renderOrder = 3;
  scene.add(wind.mesh);

  // Air traffic: craft streaming along lanes beside the corridor and crossing it high above
  const craftCount = 70;
  const craftGeo = new PlaneGeometry(1, 1);
  const aLane = new Float32Array(craftCount * 4); // x, y, z0, speed
  const aKind = new Float32Array(craftCount * 2); // cross (0/1), seed
  for (let i = 0; i < craftCount; i++) {
    const cross = true;
    const lane = Math.floor(Math.random() * 6);
    const side = lane % 2 === 0 ? -1 : 1;
    if (!cross) {
      aLane[i * 4] = side * (20 + (lane >> 1) * 14 + (Math.random() - 0.5) * 3);
      aLane[i * 4 + 1] = [6, 16, 30][lane >> 1] + (Math.random() - 0.5) * 3;
      aLane[i * 4 + 2] = Math.random() * 548;
      aLane[i * 4 + 3] = (side > 0 ? 1 : -1) * (14 + Math.random() * 10);
    } else {
      aLane[i * 4] = Math.random() * 400;
      aLane[i * 4 + 1] = 60 + Math.random() * 50;
      aLane[i * 4 + 2] = Math.floor(Math.random() * 6) * 91;
      aLane[i * 4 + 3] = (Math.random() < 0.5 ? -1 : 1) * (18 + Math.random() * 10);
    }
    aKind[i * 2] = cross ? 1 : 0;
    aKind[i * 2 + 1] = Math.random();
  }
  craftGeo.setAttribute("aLane", new InstancedBufferAttribute(aLane, 4));
  craftGeo.setAttribute("aKind", new InstancedBufferAttribute(aKind, 2));
  const craftMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uSkyHorizon: { value: new Color() },
      uTraffic: { value: 1 },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aLane;
      attribute vec2 aKind;
      uniform float uTime;
      uniform float uTravelZ;
      varying vec2 vUv;
      varying float vFade;
      varying float vSeed;
      void main() {
        vUv = uv;
        vSeed = aKind.y;
        vec3 pos;
        vec3 dir;
        if (aKind.x < 0.5) {
          pos = vec3(aLane.x, aLane.y, mod(aLane.z + uTravelZ + aLane.w * uTime + 520.0, 548.0) - 520.0);
          dir = vec3(0.0, 0.0, sign(aLane.w));
        } else {
          pos = vec3(mod(aLane.x + aLane.w * uTime, 400.0) - 200.0, aLane.y, mod(aLane.z + uTravelZ + 520.0, 548.0) - 520.0);
          dir = vec3(sign(aLane.w), 0.0, 0.0);
        }
        vec3 side = normalize(cross(dir, cameraPosition - pos) + vec3(1e-4));
        float len = 6.0;
        vec3 wp = pos + dir * (position.y * len) + side * (position.x * 1.1);
        float dist = length(pos - cameraPosition);
        vFade = smoothstep(-520.0, -430.0, pos.z) * smoothstep(8.0, 25.0, dist) * (1.0 - smoothstep(260.0, 520.0, dist));
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTraffic;
      uniform float uTime;
      varying vec2 vUv;
      varying float vFade;
      varying float vSeed;
      void main() {
        vec2 q = clamp(vUv, 0.0, 1.0);
        float across = exp(-pow((q.x - 0.5) * 5.0, 2.0));
        float head = exp(-pow((q.y - 0.92) * 14.0, 2.0));
        float tail = exp(-pow((q.y - 0.08) * 14.0, 2.0));
        float body = smoothstep(0.0, 0.3, q.y) * smoothstep(1.0, 0.7, q.y) * 0.12;
        float strobe = step(0.93, fract(uTime * 1.3 + vSeed * 7.0));
        vec3 col = vec3(2.6, 2.3, 1.8) * head + vec3(2.8, 0.25, 0.1) * tail * (0.7 + 0.6 * strobe) + vec3(0.6, 0.55, 0.5) * body;
        gl_FragColor = vec4(col * across * vFade * uTraffic * 1.6, 1.0);
      }
    `,
  });
  const craftMesh = new InstancedMesh(craftGeo, craftMat, craftCount);
  craftMesh.frustumCulled = false;
  craftMesh.renderOrder = 4;
  for (let i = 0; i < craftCount; i++) craftMesh.setMatrixAt(i, dummy.matrix);
  scene.add(craftMesh);
  let flash = 0;
  let cloudWind = 4;
  let nextFlash = 2;

  return {
    name: "spires",
    lateScene,
    skyDriftX: () => skyMat.uniforms.uCloudDrift.value,
    skyMesh: sky.mesh,
    label: "Cloud Spires",
    scene,
    applyVariation({ palette, dist, seed }) {
      const rnd = seed != null;
      const sunDir = dist.sunDir ? new Vector3(...dist.sunDir).normalize() : new Vector3(0.34, 0.16, -0.93).normalize();
      if (rnd) {
        if (Math.random() < 0.5) sunDir.x = -sunDir.x;
        sunDir.x += (Math.random() - 0.5) * 0.28;
        sunDir.y = Math.max(0.06, Math.min(0.42, sunDir.y + (Math.random() - 0.5) * 0.10));
        sunDir.normalize();
      }
      const sunCol = dist.sunCol ? new Color(...dist.sunCol) : palette.accent.clone().multiplyScalar(1.3);
      const skyZenith = dist.skyZenith ? new Color(...dist.skyZenith) : palette.bg.clone();
      const skyHorizon = dist.skyHorizon ? new Color(...dist.skyHorizon) : palette.primary.clone();
      const cloudDark = dist.cloudDark ? new Color(...dist.cloudDark) : palette.bg.clone().multiplyScalar(1.5);
      const cloudY = (dist.cloudY ?? -12.5) + (rnd ? (Math.random() - 0.5) * 4.0 : 0.0);
      const mistDensity = (dist.mistDensity ?? 1.0) * (rnd ? 0.65 + Math.random() * 0.72 : 1.0);
      const spireSpread = (dist.spireSpread ?? 1.0) * (rnd ? 0.80 + Math.random() * 0.44 : 1.0);
      const spireHeight = (dist.spireHeight ?? 1.18) * (rnd ? 0.78 + Math.random() * 0.48 : 1.0);
      const baseWin = dist.windowGlow ?? 0.85;
      const windowGlow = baseWin > 0.01 ? baseWin * (rnd ? 0.72 + Math.random() * 0.56 : 1.0) : 0.0;

      skyMat.uniforms.uAccent.value.copy(palette.accent);
      skyMat.uniforms.uSunDir.value.copy(sunDir);
      skyMat.uniforms.uSunCol.value.copy(sunCol);
      skyMat.uniforms.uSkyZenith.value.copy(skyZenith);
      skyMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      skyMat.uniforms.uCloudDark.value.copy(cloudDark);
      skyMat.uniforms.uCloudCover.value = Math.max(0.15, Math.min(0.88, (dist.cloudCover ?? 0.48) + (rnd ? (Math.random() - 0.5) * 0.32 : 0.0)));
      skyMat.uniforms.uCloudY.value = cloudY;
      skyMat.uniforms.uStarVis.value = dist.starVis ?? 0.0;
      skyMat.uniforms.uLightning.value = dist.lightning ?? 0.0;
      cloudWind = (Math.random() < 0.5 ? -1 : 1) * (dist.lightning ? 6 + Math.random() * 5 : 1.5 + Math.random() * 5);
      // City light on the clouds where the sky is dark enough for it to show
      skyMat.uniforms.uCityGlow.value = windowGlow * (1.0 - Math.min(1, sunCol.r * 0.3));
      craftMat.uniforms.uTraffic.value = dist.traffic ?? 1.0;
      craftMat.uniforms.uSkyHorizon.value.copy(skyHorizon);

      spireMat.uniforms.uAccent.value.copy(palette.accent);
      spireMat.uniforms.uAccentHot.value.copy(palette.accentHot);
      spireMat.uniforms.uSecondary.value.copy(palette.secondary);
      spireMat.uniforms.uSunDir.value.copy(sunDir);
      spireMat.uniforms.uSunCol.value.copy(sunCol);
      spireMat.uniforms.uSkyZenith.value.copy(skyZenith);
      spireMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      spireMat.uniforms.uCloudDark.value.copy(cloudDark);
      spireMat.uniforms.uSpireSpread.value = spireSpread;
      spireMat.uniforms.uSpireHeight.value = spireHeight;
      spireMat.uniforms.uCloudY.value = cloudY;
      spireMat.uniforms.uMistDensity.value = mistDensity;
      spireMat.uniforms.uRuinMix.value = Math.max(0.0, Math.min(1.0, (dist.ruinMix ?? 0.25) + (rnd ? (Math.random() - 0.5) * 0.35 : 0.0)));
      spireMat.uniforms.uWindowGlow.value = windowGlow;

      const archesOn = dist.arches === true;
      podMesh.visible = archesOn && windowGlow > 0.01;
      bridgeMesh.visible = archesOn;
      bridgeMat.uniforms.uSpireSpread.value = spireSpread;
      bridgeMat.uniforms.uSpireHeight.value = spireHeight;
      bridgeMat.uniforms.uSunDir.value.copy(sunDir);
      bridgeMat.uniforms.uSunCol.value.copy(sunCol);
      bridgeMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      bridgeMat.uniforms.uCloudDark.value.copy(cloudDark);
      bridgeMat.uniforms.uAccent.value.copy(palette.accent);
      bridgeMat.uniforms.uSecondary.value.copy(palette.secondary);
      bridgeMat.uniforms.uWindowGlow.value = windowGlow;
      bridgeMat.uniforms.uRuinMix.value = spireMat.uniforms.uRuinMix.value;

      bHaloMesh.visible = archesOn;
      bHaloMat.uniforms.uSpireSpread.value = spireSpread;
      bHaloMat.uniforms.uSpireHeight.value = spireHeight;
      bHaloMat.uniforms.uAccent.value.copy(palette.accent);
      bHaloMat.uniforms.uSecondary.value.copy(palette.secondary);
      bHaloMat.uniforms.uWindowGlow.value = windowGlow;

      haloMat.uniforms.uSpireSpread.value = spireSpread;
      haloMat.uniforms.uSpireHeight.value = spireHeight;
      haloMat.uniforms.uAccentHot.value.copy(palette.accentHot);
      haloMat.uniforms.uWindowGlow.value = windowGlow;

      mistMat.uniforms.uCloudY.value = cloudY;
      mistMat.uniforms.uMistDensity.value = mistDensity;
      mistMat.uniforms.uSunDir.value.copy(sunDir);
      mistMat.uniforms.uSunCol.value.copy(sunCol);
      mistMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      mistMat.uniforms.uCloudDark.value.copy(cloudDark);
      mistMat.uniforms.uAccent.value.copy(palette.accent);
      mistMat.uniforms.uSecondary.value.copy(palette.secondary);
      mistMat.uniforms.uArchesOn.value = archesOn ? 1.0 : 0.0;
      mistMat.uniforms.uWindowGlow.value = windowGlow;

      wind.material.uniforms.uWarmColor.value.copy(sunCol).multiplyScalar(0.5);
      wind.material.uniforms.uCoolColor.value.copy(skyHorizon);
    },
    update(ctx) {
      sky.mesh.position.copy(ctx.camPos);
      skyMat.uniforms.uTime.value = ctx.time;
      skyMat.uniforms.uTravelZ.value = ctx.travelZ;
      skyMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      skyMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      spireMat.uniforms.uTime.value = ctx.time;
      spireMat.uniforms.uTravelZ.value = ctx.travelZ;
      spireMat.uniforms.uFlightCamX.value = ctx.camPos.x;
      if (ctx.renderer) updateTowerShadows(ctx.renderer, ctx.travelZ, ctx.camPos, ctx.portalPos);
      shaftMesh.position.copy(ctx.camPos);
      shaftMat.uniforms.uShafts.value = 1.0;
      skyMat.uniforms.uCloudDrift.value += cloudWind * (ctx.dt || 0);
      craftMat.uniforms.uTime.value = ctx.time;
      craftMat.uniforms.uTravelZ.value = ctx.travelZ;
      if (skyMat.uniforms.uLightning.value > 0.1 && ctx.dt > 0) {
        nextFlash -= ctx.dt;
        if (nextFlash <= 0) {
          flash = 1;
          nextFlash = 2.5 + Math.random() * 5;
          skyMat.uniforms.uLightningSeed.value = Math.random() * 100;
        }
        flash = Math.max(0, flash - ctx.dt * 3.5);
      } else {
        flash = 0;
      }
      const flicker = flash > 0 ? flash * (0.6 + 0.4 * Math.sin(ctx.time * 60)) : 0;
      skyMat.uniforms.uFlash.value = flicker;
      spireMat.uniforms.uFlash.value = flicker;
      spireMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      spireMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      if (bridgeMesh.visible) {
        bridgeMat.uniforms.uTime.value = ctx.time;
        bridgeMat.uniforms.uTravelZ.value = ctx.travelZ;
        bridgeMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
        bHaloMat.uniforms.uTime.value = ctx.time;
        bHaloMat.uniforms.uTravelZ.value = ctx.travelZ;
        bHaloMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      }

      haloMat.uniforms.uTime.value = ctx.time;
      haloMat.uniforms.uTravelZ.value = ctx.travelZ;

      mistMat.uniforms.uTime.value = ctx.time;
      mistMat.uniforms.uTravelZ.value = ctx.travelZ;

      wind.material.uniforms.uTime.value = ctx.time;
      wind.material.uniforms.uTravelZ.value = ctx.travelZ;
      wind.material.uniforms.uBoost.value = ctx.boost;
      wind.material.uniforms.uPortalPos.value.copy(ctx.portalPos);
      wind.material.uniforms.uPortalOpen.value = ctx.portalOpen;
    },
  };
}

// ---------------------------------------------------------------------------
// WORLD 8: CRYSTAL CAVERN (Subterranean Naica Crystal Cave, Wet Rock Tunnel & Refractive Quartz Clusters)
// ---------------------------------------------------------------------------
function createCrystalCavernWorld(NOISE_GLSL, createStreakField) {
  const scene = new Scene();

  // Procedural seamless 256x256 wet fractured cave-limestone / basalt normal + cavity detail map
  function createCaveRockMaps(size = 256) {
    const hBuf = new Float32Array(size * size);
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
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++) {
        const u = x / size;
        const r1 = 1.0 - Math.abs(tnoise(u, v, 5, 2.3) * 2 - 1);
        const r2 = 1.0 - Math.abs(tnoise(u + 0.31, v + 0.17, 11, 6.7) * 2 - 1);
        const r3 = 1.0 - Math.abs(tnoise(u * 0.7 + v * 0.7, v * 0.7 - u * 0.7, 22, 11.1) * 2 - 1);
        const g1 = tnoise(u, v, 48, 17.5);
        hBuf[y * size + x] = r1 * r1 * 0.42 + r2 * r2 * 0.30 + r3 * 0.18 + g1 * 0.10;
      }
    }
    const normData = new Uint8Array(size * size * 4);
    const detData = new Uint8Array(size * size * 4);
    const str = 5.6;
    for (let y = 0; y < size; y++) {
      const ym = (y - 1 + size) % size, yp = (y + 1) % size;
      for (let x = 0; x < size; x++) {
        const xm = (x - 1 + size) % size, xp = (x + 1) % size;
        const hL = hBuf[y * size + xm], hR = hBuf[y * size + xp];
        const hD = hBuf[ym * size + x], hU = hBuf[yp * size + x];
        const hC = hBuf[y * size + x];
        const dx = (hL - hR) * str;
        const dy = (hD - hU) * str;
        const invL = 1.0 / Math.hypot(dx, dy, 1.0);
        const i4 = (y * size + x) * 4;
        normData[i4]     = Math.round((dx * invL * 0.5 + 0.5) * 255);
        normData[i4 + 1] = Math.round((dy * invL * 0.5 + 0.5) * 255);
        normData[i4 + 2] = Math.round((invL * 0.5 + 0.5) * 255);
        normData[i4 + 3] = 255;
        detData[i4]     = Math.round(Math.max(0, Math.min(1, hC)) * 255);
        detData[i4 + 1] = Math.round(Math.max(0, Math.min(1, 0.35 + hC * 0.85)) * 255);
        detData[i4 + 2] = Math.round(tnoise(x / size, y / size, 64, 29.3) * 255);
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
  const caveMaps = createCaveRockMaps(256);

  // 1. Deep Subterranean Cavern Backdrop (luminous misty cavern core at the far end of the tunnel)
  const skyGeo = new SphereGeometry(650, 32, 20);
  const skyMat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uMistCol: { value: new Color(0.18, 0.16, 0.14) },
      uCoreCol: { value: new Color(1.45, 1.15, 0.78) },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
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
      uniform vec3 uMistCol;
      uniform vec3 uCoreCol;
      uniform vec3 uAccent;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        // Deep moody subterranean grotto with softly backlit luminous mineral depth mist (eliminates flat black pinhole!)
        float coreAlign = max(dot(d, normalize(vec3(0.0, 0.02, -1.0))), 0.0);
        vec3 col = uMistCol * 0.22 + uCoreCol * (0.26 * pow(coreAlign, 3.2) + 0.48 * pow(coreAlign, 16.0));
        if (uPortalOpen > 0.005) {
          float pAlign = max(dot(d, normalize(uPortalPos)), 0.0);
          col += uAccent * 0.75 * pow(pAlign, 12.0) * uPortalOpen;
          col += (uAccent + vec3(0.55)) * pow(pAlign, 68.0) * 1.2 * uPortalOpen;
        }
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const sky = new Mesh(skyGeo, skyMat);
  sky.renderOrder = 5;
  scene.add(sky);

  // 2. Enclosing 3D Subterranean Cave Rock Tunnel (snapped vertex cells -> 100% rigid wet cave walls & ceiling!)
  const CAVE_RADIUS_GLSL = /* glsl */ `
    float evalCaveRadius(float ang, float wz, float radScale) {
      vec3 sp = vec3(cos(ang) * 2.2, sin(ang) * 2.2, wz * 0.022);
      float n1 = fbm3(sp);
      float n2 = fbm3(sp * 2.3 + vec3(4.1, -2.7, 1.9));
      // Organic rocky alcoves, stalactite ceiling overhangs, slightly broader cavern floor
      float oval = 1.0 + 0.12 * cos(ang * 2.0) - 0.08 * sin(ang);
      float baseR = (25.5 + (n1 - 0.45) * 14.0 + (n2 - 0.5) * 6.5) * oval * radScale;
      return max(baseR, 17.5);
    }

    // Keep clusters evenly distributed 360-degrees around the cave tunnel for every density; vary angular spiral twist!
    float remapCrystalAngle(float baseAng, float layoutMode, float angleShift) {
      float twist = layoutMode * 1.15;
      return baseAng + angleShift + twist;
    }
  `;

  // Pre-build 68 radiating crystal cluster anchors (and pick 22 evenly distributed hero clusters as real point lights on the cave rock!)
  const clusterCount = 68;
  const perCluster = 7;
  const count = clusterCount * perCluster;
  const clusterAnchors = [];
  const crystalLightUniforms = [];
  for (let c = 0; c < clusterCount; c++) {
    const baseAng = (c * 2.39996) + (Math.random() - 0.5) * 0.45;
    const baseZ = -480 + (c / clusterCount) * 510 + (Math.random() - 0.5) * 14.0;
    const isMegaBeam = (c % 5 === 0);
    clusterAnchors.push({ baseAng, baseZ, isMegaBeam });
    if (c % 3 === 0 && crystalLightUniforms.length < 22) {
      crystalLightUniforms.push(new Vector4(baseAng, baseZ, isMegaBeam ? 1.45 : 1.0, c * 1.7));
    }
  }

  const caveLen = 540;
  const caveSegZ = 128;
  const caveGeo = new CylinderGeometry(1, 1, caveLen, 56, caveSegZ, true);
  caveGeo.rotateX(Math.PI / 2); // Align tunnel along Z
  const caveMat = new ShaderMaterial({
    side: BackSide,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uRockDark: { value: new Color(0.045, 0.038, 0.034) },
      uRockLight: { value: new Color(0.16, 0.135, 0.115) },
      uCrystalTip: { value: new Color(1.18, 1.12, 0.98) },
      uMistCol: { value: new Color(0.18, 0.16, 0.14) },
      uCoreCol: { value: new Color(1.45, 1.15, 0.78) },
      uCorridorRad: { value: 1.0 },
      uLayoutMode: { value: 0.0 },
      uAngleShift: { value: 0.0 },
      uClusterDensity: { value: 0.85 },
      uRockNormal: { value: caveMaps.normalMap },
      uRockDetail: { value: caveMaps.detailMap },
      uCLights: { value: crystalLightUniforms },
    },
    vertexShader: /* glsl */ `
      uniform float uTravelZ;
      uniform float uCorridorRad;
      varying vec3 vWorldPos;
      varying vec3 vWPos; // world-locked continuous coordinate
      varying vec2 vDirXY;
      varying float vWZ;
      ${NOISE_GLSL}
      ${CAVE_RADIUS_GLSL}

      void main() {
        const float cellZ = ${caveLen.toFixed(1)} / ${caveSegZ.toFixed(1)};
        float zFrac = mod(uTravelZ, cellZ);
        float z = position.z + zFrac - 245.0;
        float wz = z - uTravelZ;
        vec2 dirXY = normalize(position.xy);
        float ang = atan(dirXY.y, dirXY.x);

        float r = evalCaveRadius(ang, wz, uCorridorRad);
        // Subtle organic cavern meander so tunnel curves gently in the distance
        float bendX = sin(wz * 0.0085) * 4.5;
        float bendY = cos(wz * 0.0072) * 2.5;
        vec3 wp = vec3(dirXY.x * r + bendX, dirXY.y * r + bendY, z);

        vWorldPos = wp;
        vWPos = vec3(wp.x, wp.y, wz);
        vDirXY = dirXY;
        vWZ = wz;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uRockDark;
      uniform vec3 uRockLight;
      uniform vec3 uCrystalTip;
      uniform vec3 uMistCol;
      uniform vec3 uCoreCol;
      uniform float uCorridorRad;
      uniform float uLayoutMode;
      uniform float uAngleShift;
      uniform float uClusterDensity;
      uniform sampler2D uRockNormal;
      uniform sampler2D uRockDetail;
      uniform vec4 uCLights[22];
      varying vec3 vWorldPos;
      varying vec3 vWPos;
      varying vec2 vDirXY;
      varying float vWZ;
      ${NOISE_GLSL}
      ${CAVE_RADIUS_GLSL}

      vec3 sampleTriNormal(vec3 p, vec3 baseN, float sc) {
        vec3 w = pow(abs(baseN), vec3(4.0));
        w /= max(w.x + w.y + w.z, 0.001);
        vec3 tX = texture2D(uRockNormal, p.zy * sc).xyz * 2.0 - 1.0;
        vec3 tY = texture2D(uRockNormal, p.xz * sc).xyz * 2.0 - 1.0;
        vec3 tZ = texture2D(uRockNormal, p.xy * sc).xyz * 2.0 - 1.0;
        return normalize(baseN + vec3(0.0, tX.y, tX.x) * w.x + vec3(tY.x, 0.0, tY.y) * w.y + vec3(tZ.x, tZ.y, 0.0) * w.z);
      }

      vec4 sampleTriDetail(vec3 p, vec3 baseN, float sc) {
        vec3 w = pow(abs(baseN), vec3(4.0));
        w /= max(w.x + w.y + w.z, 0.001);
        return texture2D(uRockDetail, p.zy * sc) * w.x + texture2D(uRockDetail, p.xz * sc) * w.y + texture2D(uRockDetail, p.xy * sc) * w.z;
      }

      void main() {
        vec3 V = normalize(cameraPosition - vWorldPos);
        // Smooth seamless 360-degree inward-facing cave normal (using continuous vDirXY — ZERO atan branch seam!)
        float ang = atan(vDirXY.y, vDirXY.x);
        float ea = 0.035;
        float ez = 0.85;
        float r0 = evalCaveRadius(ang, vWZ, uCorridorRad);
        float rA = evalCaveRadius(ang + ea, vWZ, uCorridorRad);
        float rZ = evalCaveRadius(ang, vWZ + ez, uCorridorRad);
        vec3 p0 = vec3(cos(ang) * r0, sin(ang) * r0, vWZ);
        vec3 pA = vec3(cos(ang + ea) * rA, sin(ang + ea) * rA, vWZ);
        vec3 pZ = vec3(cos(ang) * rZ, sin(ang) * rZ, vWZ + ez);
        vec3 baseN = normalize(cross(pZ - p0, pA - p0)); // Points inward into cavern!
        if (dot(baseN, -vec3(cos(ang), sin(ang), 0.0)) < 0.0) baseN = -baseN;

        // Hardware-mipmapped triplanar wet cave rock normal & cavity detail maps (crisp sculpted stone, zero blurry swirl)
        vec4 det1 = sampleTriDetail(vWPos, baseN, 0.055);
        vec4 det2 = sampleTriDetail(vWPos, baseN, 0.18);
        vec3 n1 = sampleTriNormal(vWPos, baseN, 0.055);
        vec3 n2 = sampleTriNormal(vWPos, baseN, 0.18);
        vec3 N = normalize(mix(baseN, normalize(n1 * 0.58 + n2 * 0.42), 0.82));

        float ao = det1.g * 0.62 + det2.g * 0.38;
        float cav = det1.r * 0.55 + det2.r * 0.45;
        float wet = smoothstep(0.35, 0.80, fbm3(vWPos * 0.06));

        vec3 albedo = mix(uRockDark, uRockLight, smoothstep(0.20, 0.82, cav)) * (0.42 + 0.65 * ao);
        albedo *= mix(1.0, 0.62, wet * 0.6);

        // Real point-light illumination cast by the 22 glowing crystal clusters onto the dark wet cave rock!
        vec3 directCrystalDiff = vec3(0.0);
        vec3 directCrystalSpec = vec3(0.0);
        for (int i = 0; i < 22; i++) {
          // Low-discrepancy golden-ratio rank so crystal point lights thin evenly along Z at any density!
          if (fract(float(i) * 0.6180339887) > uClusterDensity) continue;
          vec4 cl = uCLights[i];
          float lz = mod(cl.y + uTravelZ + 480.0, 510.0) - 480.0;
          if (abs(vWorldPos.z - lz) > 38.0) continue;
          float lwz = lz - uTravelZ;
          float lAng = remapCrystalAngle(cl.x, uLayoutMode, uAngleShift);
          float lR = max(evalCaveRadius(lAng, lwz, uCorridorRad) - 4.5, 12.0);
          vec3 lPos = vec3(
            cos(lAng) * lR + sin(lwz * 0.0085) * 4.5,
            sin(lAng) * lR + cos(lwz * 0.0072) * 2.5,
            lz
          );
          vec3 toL = lPos - vWorldPos;
          float d2 = dot(toL, toL);
          if (d2 < 1400.0) {
            float invD = inversesqrt(max(d2, 0.25));
            vec3 L = toL * invD;
            // Localized colored crystal light pool around each cluster, illuminating sculpted wet cavern walls
            float atten = (cl.z * 4.6) * exp(-d2 * 0.0022) / (1.0 + d2 * 0.032);
            float ndl = max(dot(N, L), 0.0);
            float wrap = clamp(dot(N, L) * 0.40 + 0.60, 0.0, 1.0);
            vec3 H = normalize(L + V);
            float sp = pow(max(dot(N, H), 0.0), mix(24.0, 96.0, wet)) * mix(0.18, 1.35, wet);
            directCrystalDiff += uCrystalTip * (ndl * 0.88 + wrap * 0.28) * atten;
            directCrystalSpec += uCrystalTip * sp * atten;
          }
        }

        // Crisp dark wet basalt cavern walls catching localized crystal light & subtle wet mineral glints (no polka dots!)
        float aoCrag = pow(ao, 1.55);
        vec3 coreDir = normalize(vec3(0.0, 0.0, -260.0) - vWorldPos);
        float coreGraz = pow(max(dot(N, coreDir) * 0.5 + 0.5, 0.0), 2.0);
        vec3 bounceAmb = (uMistCol * 0.20 + uCoreCol * 0.08 * coreGraz) * (0.14 + 0.86 * aoCrag);
        float rockFres = pow(1.0 - max(dot(N, V), 0.0), 3.6) * (0.30 + 0.70 * wet);
        // Delicate refracted crystal caustic shimmer where crystals illuminate wet rock
        float c1 = 1.0 - abs(vnoise3(vWPos * 0.15 + vec3(0.0, uTime * 0.16, uTime * 0.10)) * 2.0 - 1.0);
        float c2 = 1.0 - abs(vnoise3(vWPos * 0.25 - vec3(uTime * 0.12, 0.0, uTime * 0.14)) * 2.0 - 1.0);
        float caustic = pow(c1 * c2, 3.0) * wet;

        vec3 col = albedo * (bounceAmb + directCrystalDiff * (0.28 + 0.72 * aoCrag));
        col += directCrystalSpec * (0.85 + 0.65 * caustic * 2.2)
             + (uMistCol * 0.16 + uCrystalTip * 0.14) * rockFres * aoCrag;

        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          col += albedo * uAccent * 1.4 * clamp(dot(N, toP / max(pDist, 0.001)) * 0.6 + 0.4, 0.0, 1.0) * exp(-pDist * 0.012) * uPortalOpen;
        }

        // Luminous subterranean cavern depth fog (silhouettes distant crystal clusters in glowing mineral mist!)
        float dist = length(vWorldPos - cameraPosition);
        float fog = smoothstep(85.0, 440.0, dist);
        float coreAlign = max(dot(normalize(vWorldPos - cameraPosition), vec3(0.0, 0.02, -1.0)), 0.0);
        vec3 fogCol = uMistCol * 0.22 + uCoreCol * 0.22 * pow(coreAlign, 3.0);
        col = mix(col, fogCol, fog);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const caveMesh = new Mesh(caveGeo, caveMat);
  caveMesh.frustumCulled = false;
  caveMesh.renderOrder = 1;
  scene.add(caveMesh);

  // 3. True Terminated Hexagonal Quartz / Selenite Crystal Geometry (straight hexagonal prism + 6-sided pyramidal tip!)
  function buildQuartzCrystalGeo() {
    const sides = 6;
    const shaftH = 0.78;
    const positions = [];
    const uvs = [];
    const pushTri = (a, b, c, ua, ub, uc) => {
      positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      uvs.push(ua[0], ua[1], ub[0], ub[1], uc[0], uc[1]);
    };
    const ring = (r, y) => {
      const pts = [];
      for (let i = 0; i < sides; i++) {
        const a = (i / sides) * Math.PI * 2;
        // Slight natural hexagonal crystal asymmetry so prisms look real, not CAD-perfect
        const asym = 0.92 + 0.16 * ((i % 2 === 0) ? 1.0 : 0.35);
        pts.push([Math.cos(a) * r * asym, y, Math.sin(a) * r * asym]);
      }
      return pts;
    };
    const rBot = ring(1.04, 0.0);
    const rTop = ring(0.94, shaftH);
    const tip = [0.02, 1.0, -0.02];

    for (let i = 0; i < sides; i++) {
      const ni = (i + 1) % sides;
      const u0 = i / sides, u1 = (i + 1) / sides;
      // Outward-facing CCW prism shaft quad (2 triangles)
      pushTri(rBot[i], rTop[ni], rBot[ni], [u0, 0], [u1, shaftH], [u1, 0]);
      pushTri(rBot[i], rTop[i], rTop[ni], [u0, 0], [u0, shaftH], [u1, shaftH]);
      // Outward-facing CCW 6-sided pyramidal termination facet
      pushTri(rTop[i], tip, rTop[ni], [u0, shaftH], [(u0 + u1) * 0.5, 1.0], [u1, shaftH]);
    }
    const g = new BufferGeometry();
    g.setAttribute("position", new Float32BufferAttribute(positions, 3));
    g.setAttribute("uv", new Float32BufferAttribute(uvs, 2));
    g.computeVertexNormals(); // Non-indexed -> razor-sharp flat crystal facets!
    return g;
  }

  const crystalGeo = buildQuartzCrystalGeo();
  const crystalMesh = new InstancedMesh(crystalGeo, null, count);
  crystalMesh.frustumCulled = false;
  crystalMesh.renderOrder = 2;

  const cPos = new Float32Array(count * 4); // x, y, z, angle
  const cDim = new Float32Array(count * 4); // rad, len, tiltZ, seed
  const cDir = new Float32Array(count * 3); // splayX, splayY, splayZ (cluster fan-out!)
  const cCluster = new Float32Array(count); // normalized cluster hash in [0,1] for density gating
  const dummy = new Object3D();

  let idx = 0;
  for (let c = 0; c < clusterCount; c++) {
    const { baseAng, baseZ, isMegaBeam } = clusterAnchors[c];
    // Deterministic per-cluster rank (golden-ratio scrambled so lowering density thins evenly along Z!)
    const cRank = (c * 0.6180339887) % 1.0;

    for (let k = 0; k < perCluster; k++) {
      const isHero = (k === 0);
      const ang = baseAng + (Math.random() - 0.5) * 0.24;
      const r = 23.0 + Math.random() * 5.5;
      cPos[idx * 4] = Math.cos(ang) * r;
      cPos[idx * 4 + 1] = Math.sin(ang) * r * 0.92;
      cPos[idx * 4 + 2] = baseZ + (Math.random() - 0.5) * 5.0;
      cPos[idx * 4 + 3] = ang;

      const rad = isHero
        ? (isMegaBeam ? (1.8 + Math.random() * 1.4) : (1.5 + Math.random() * 1.5))
        : (0.65 + Math.random() * 1.25);
      const len = isHero
        ? (isMegaBeam ? (22.0 + Math.random() * 16.0) : (12.0 + Math.random() * 12.0))
        : (5.5 + Math.random() * 10.5);
      cDim[idx * 4] = rad;
      cDim[idx * 4 + 1] = len;
      cDim[idx * 4 + 2] = (Math.random() - 0.5) * 0.85;
      cDim[idx * 4 + 3] = Math.random();

      cDir[idx * 3] = (Math.random() - 0.5) * (isHero ? 0.25 : 0.65);
      cDir[idx * 3 + 1] = (Math.random() - 0.5) * (isHero ? 0.25 : 0.65);
      cDir[idx * 3 + 2] = (Math.random() - 0.5) * 0.55;
      cCluster[idx] = cRank;

      dummy.position.set(0, 0, 0);
      dummy.updateMatrix();
      crystalMesh.setMatrixAt(idx, dummy.matrix);
      idx++;
    }
  }
  crystalGeo.setAttribute("aCPos", new InstancedBufferAttribute(cPos, 4));
  crystalGeo.setAttribute("aCDim", new InstancedBufferAttribute(cDim, 4));
  crystalGeo.setAttribute("aCDir", new InstancedBufferAttribute(cDir, 3));
  crystalGeo.setAttribute("aCCluster", new InstancedBufferAttribute(cCluster, 1));

  const crystalMat = new ShaderMaterial({
    transparent: true,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uCrystalBase: { value: new Color(0.34, 0.36, 0.42) },
      uCrystalTip: { value: new Color(1.18, 1.12, 0.98) },
      uCrystalSpec: { value: new Color(1.95, 1.82, 1.55) },
      uMistCol: { value: new Color(0.18, 0.16, 0.14) },
      uCoreCol: { value: new Color(1.45, 1.15, 0.78) },
      uCrystalScale: { value: 1.08 },
      uCrystalThick: { value: 1.0 },
      uCorridorRad: { value: 1.0 },
      uFacetGlow: { value: 1.0 },
      uLayoutMode: { value: 0.0 },
      uAngleShift: { value: 0.0 },
      uClusterDensity: { value: 0.85 },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aCPos;
      attribute vec4 aCDim;
      attribute vec3 aCDir;
      attribute float aCCluster;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uCrystalScale;
      uniform float uCrystalThick;
      uniform float uCorridorRad;
      uniform float uLayoutMode;
      uniform float uAngleShift;
      uniform float uClusterDensity;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vNormal;
      varying vec2 vUv;
      varying float vTip;
      varying float vSeed;
      ${NOISE_GLSL}
      ${CAVE_RADIUS_GLSL}

      void main() {
        // Gate cluster density cleanly so randomize varies sparse mega-crystal halls vs dense encrusted geodes!
        if (aCCluster > uClusterDensity) {
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        float z = mod(aCPos.z + uTravelZ + 480.0, 510.0) - 480.0;
        float wz = z - uTravelZ;
        float bendX = sin(wz * 0.0085) * 4.5;
        float bendY = cos(wz * 0.0072) * 2.5;

        // Plant every crystal cluster base deeply INSIDE the exact rocky cave wall (ZERO exposed base corners!)
        float ang = remapCrystalAngle(aCPos.w, uLayoutMode, uAngleShift);
        float caveR = evalCaveRadius(ang, wz, uCorridorRad);
        float plantR = caveR + 5.8;
        vec2 wallPos = vec2(cos(ang) * plantR, sin(ang) * plantR);
        vec2 xy = wallPos + vec2(bendX, bendY);

        // Radiate inward from the rock cave walls with organic crisscrossing geode / Naica diagonal angles!
        vec2 inDir = -vec2(cos(ang), sin(ang));
        float diagBoost = (uLayoutMode > 1.5 && uLayoutMode < 2.5) ? 2.1 : 1.45;
        vec3 up = normalize(vec3(inDir.x + aCDir.x * 1.25, inDir.y + aCDir.y * 1.25, (aCDim.z + aCDir.z) * diagBoost));
        vec3 side = normalize(cross(up, vec3(0.0, 0.0, 1.0) + vec3(0.02, 0.01, 0.0)));
        vec3 fwd = cross(side, up);

        // Clamp crystal length so tips protrude boldly into the cavern without ever crossing the central flight corridor
        float maxSafeLen = max(plantR - 9.8, 7.0);
        float len = min((aCDim.y + 4.5) * uCrystalScale, maxSafeLen);
        float rad = aCDim.x * uCrystalScale * uCrystalThick;

        vec3 localP = side * (position.x * rad) + up * (position.y * len) + fwd * (position.z * rad);
        vec3 localN = normalize(side * normal.x + up * normal.y + fwd * normal.z);

        vec3 worldPos = vec3(xy, z) + localP;
        vWorldPos = worldPos;
        vObjPos = vec3(position.x * rad, position.y * len, position.z * rad);
        vNormal = localN;
        vUv = uv;
        vTip = position.y;
        vSeed = aCDim.w;
        gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uCrystalBase;
      uniform vec3 uCrystalTip;
      uniform vec3 uCrystalSpec;
      uniform vec3 uMistCol;
      uniform vec3 uCoreCol;
      uniform float uFacetGlow;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vNormal;
      varying vec2 vUv;
      varying float vTip;
      varying float vSeed;
      ${NOISE_GLSL}

      void main() {
        float farAlpha = smoothstep(-478.0, -395.0, vWorldPos.z);
        if (farAlpha < 0.005) discard;

        vec3 N = normalize(vNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 coreDir = normalize(vec3(0.0, 0.05, -260.0) - vWorldPos);

        // Subtle horizontal quartz crystal growth striations on the prism shaft (classic real mineral texture!)
        float isShaft = smoothstep(0.80, 0.74, vTip);
        float stria = (sin(vObjPos.y * 8.5 + vSeed * 31.0) * 0.55 + sin(vObjPos.y * 19.0 - vSeed * 17.0) * 0.45) * 0.032 * isShaft;
        vec3 striaN = normalize(N + vec3(0.0, stria, stria * 0.5));

        // Razor-thin hexagonal prism ridge & crown shoulder edge catch (light-driven, NOT a neon wireframe!)
        float faceU = fract(vUv.x * 6.0);
        float sideEdge = 1.0 - smoothstep(0.0, 0.022, min(faceU, 1.0 - faceU));
        float crownEdge = 1.0 - smoothstep(0.0, 0.012, abs(vUv.y - 0.78));
        float ridge = clamp(max(sideEdge * 0.75, crownEdge), 0.0, 1.0);

        // Internal parallax refraction: sample phantom growth chevrons & glowing mineral veils INSIDE the crystal!
        vec3 refr = refract(-V, striaN, 1.0 / 1.54);
        vec3 innerP = vObjPos * 0.44 + refr * 1.65 + vec3(vSeed * 11.3);
        float veil1 = fbm3(innerP);
        float veil2 = fbm3(innerP * 2.5 + vec3(veil1 * 1.2));
        float inclusions = smoothstep(0.38, 0.88, veil1 * 0.58 + veil2 * 0.42);
        float innerDepth = pow(clamp(vTip, 0.0, 1.0), 1.65) * (0.25 + 0.85 * inclusions);

        float ndl = max(dot(striaN, coreDir), 0.0);
        float ndv = max(dot(striaN, V), 0.0);
        // Subsurface backlit transmission (thin crystal tips & backlit facets glow vividly from within!)
        float backTrans = pow(max(dot(-V, coreDir), 0.0), 3.0) * (0.22 + 0.78 * vTip);

        // Chromatic spectral edge dispersion along sharp facets
        vec3 dispCol = vec3(
          pow(1.0 - ndv, 2.6),
          pow(1.0 - ndv, 3.4),
          pow(1.0 - ndv, 4.6)
        ) * uCrystalSpec;

        // High-contrast TIR glass mirror reflections along R = reflect(-V, N)
        // Dark obsidian-tinted reflections contrast sharply with blazing reflected crystal facets!
        vec3 R = reflect(-V, striaN);
        vec3 envCoord = R * 4.2 + vec3(vWorldPos.x * 0.04, vWorldPos.y * 0.04, (vWorldPos.z - uTravelZ) * 0.032);
        float reflStrips = pow(smoothstep(0.56, 0.92, fbm3(envCoord)), 1.8);
        float reflSharp = pow(1.0 - abs(vnoise3(envCoord * 2.3) * 2.0 - 1.0), 6.5);
        float reflPinpoint = pow(smoothstep(0.68, 0.97, vnoise3(R * 10.5 + vec3(0.0, 0.0, -uTravelZ * 0.025))), 5.0);
        float envCore = pow(max(dot(R, coreDir), 0.0), 18.0);
        float envHot = pow(max(dot(R, coreDir), 0.0), 140.0);
        vec3 envRefl = uMistCol * 0.015
                     + uCrystalTip * (reflStrips * 0.12 + reflSharp * 0.3)
                     + uCrystalSpec * (reflPinpoint * 2.6 + envCore * 0.72 + envHot * 3.2);
        float schlick = 0.04 + 0.7 * pow(1.0 - ndv, 5.0);

        // Razor-sharp gemstone facet key glints
        vec3 keyA = normalize(vec3(0.65, 0.55, 0.52));
        vec3 keyC = normalize(vec3(0.18, 0.88, -0.42));
        vec3 H1 = normalize(coreDir + V);
        vec3 H2 = normalize(keyA + V);
        vec3 H3 = normalize(keyC + V);
        float spec1 = pow(max(dot(striaN, H1), 0.0), 280.0) * 3.4;
        float spec2 = pow(max(dot(striaN, H2), 0.0), 190.0) * 1.9;
        float spec3 = pow(max(dot(striaN, H3), 0.0), 220.0) * 1.6;

        // Deep Beer-Lambert glass absorption: dark velvety obsidian-jewel shadows vs luminous translucent tips!
        float pathThick = mix(2.8, 0.55, vTip) * (0.75 + 0.65 * (1.0 - ndv));
        vec3 absorb = exp(-pathThick * (vec3(1.0) - clamp(uCrystalBase * 1.35, vec3(0.04), vec3(0.92))));
        vec3 glassInterior = mix(uCrystalBase * 0.05, uCrystalTip * 0.42, clamp(pow(vTip, 1.6) * 0.5 + inclusions * 0.3, 0.0, 1.0)) * absorb;
        vec3 transLit = glassInterior * (0.06 + 0.82 * ndl + 0.45 * innerDepth * uFacetGlow)
                      + uCrystalTip * (backTrans * 0.46 + inclusions * 0.24 * vTip) * uFacetGlow;

        // Dark saturated glass body lit from inside: glow gathers toward the tip and along inclusions
        vec3 body = uCrystalBase * uCrystalBase * (0.06 + 0.2 * ndl) * absorb * (0.25 + 1.6 * inclusions);
        float innerGlow = pow(clamp(vTip, 0.0, 1.0), 3.0) * (0.15 + 1.1 * inclusions) + backTrans * 0.5;
        vec3 col = body + uCrystalTip * uCrystalBase * 1.8 * innerGlow * uFacetGlow;
        col += uCrystalTip * pow(veil2, 6.0) * 0.6 * (0.3 + 0.7 * vTip) * uFacetGlow;
        col += envRefl * schlick * 0.45;
        float ridgeCatch = ridge * (0.3 + 0.7 * pow(1.0 - ndv, 1.2));
        col += (dispCol * 0.3 + uCrystalSpec * 0.9 * ridgeCatch) * uFacetGlow * (0.35 + 0.65 * vTip);
        col += uCrystalSpec * (spec1 + spec2 + spec3) * (1.0 + ridge * 0.9);

        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          vec3 pDir = toP / max(pDist, 0.001);
          float pSpec = pow(max(dot(striaN, normalize(pDir + V)), 0.0), 80.0);
          col += (glassInterior * 0.9 + uAccent * pSpec * 2.2) * exp(-pDist * 0.012) * uPortalOpen;
        }

        // Luminous subterranean cavern depth fog matching cave rock & sky
        float dist = length(vWorldPos - cameraPosition);
        float fog = smoothstep(95.0, 445.0, dist);
        float coreAlign = max(dot(normalize(vWorldPos - cameraPosition), vec3(0.0, 0.02, -1.0)), 0.0);
        vec3 fogCol = uMistCol * 0.22 + uCoreCol * 0.22 * pow(coreAlign, 3.0);
        col = mix(col, fogCol, fog);

        gl_FragColor = vec4(col, farAlpha);
      }
    `,
  });
  crystalMesh.material = crystalMat;
  scene.add(crystalMesh);

  // 3b. Craggy Host-Rock & Druzy Mineral-Aggregate Matrix Collars hugging the base of every crystal cluster
  //     so crystals erupt organically from rocky mineral outcrops rather than cleanly poking out of the tunnel wall!
  const matRockGeo = new IcosahedronGeometry(1, 2);
  {
    const pos = matRockGeo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      let x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const n1 = Math.sin(x * 3.7 + y * 2.9) * Math.cos(z * 4.1 - x * 2.3);
      const n2 = Math.sin(x * 8.3 - z * 7.1) * Math.cos(y * 9.2 + x * 5.4);
      const crag = 0.84 + 0.24 * Math.abs(n1) + 0.10 * n2;
      // Flatten slightly along local Y (radial axis) so each outcrop forms a wide rugged mineral mound
      pos.setXYZ(i, x * crag * 1.18, y * crag * 0.72, z * crag * 1.18);
    }
    matRockGeo.computeVertexNormals();
  }
  const rocksPerCluster = 3;
  const wallRockCount = 96;
  const rockCount = clusterCount * rocksPerCluster + wallRockCount;
  const matrixMesh = new InstancedMesh(matRockGeo, null, rockCount);
  matrixMesh.frustumCulled = false;
  matrixMesh.renderOrder = 2;

  const mAnchor = new Float32Array(rockCount * 4); // ang, zBase, radOffset, seed (negative = standalone wall outcrop)
  const mScale = new Float32Array(rockCount * 4);  // sx, sy, sz, rotY
  const mCluster = new Float32Array(rockCount);    // cluster rank for density gating (0 for standalone wall rocks)
  let ri = 0;
  for (let c = 0; c < clusterCount; c++) {
    const { baseAng, baseZ, isMegaBeam } = clusterAnchors[c];
    const cRank = (c * 0.6180339887) % 1.0;
    for (let k = 0; k < rocksPerCluster; k++) {
      const spreadA = (k === 0) ? 0.0 : (k === 1 ? -0.09 : 0.09) + (Math.random() - 0.5) * 0.04;
      const spreadZ = (k === 0) ? 0.0 : (Math.random() - 0.5) * 4.2;
      const baseSz = (isMegaBeam ? 4.8 : 3.6) * (k === 0 ? 1.15 : (0.68 + Math.random() * 0.35));
      mAnchor[ri * 4] = baseAng + spreadA;
      mAnchor[ri * 4 + 1] = baseZ + spreadZ;
      mAnchor[ri * 4 + 2] = (k === 0) ? -0.35 : (0.4 + Math.random() * 0.8);
      mAnchor[ri * 4 + 3] = 1.0 + Math.random() * 100.0;

      mScale[ri * 4] = baseSz * (0.9 + Math.random() * 0.35);
      mScale[ri * 4 + 1] = baseSz * (0.65 + Math.random() * 0.35);
      mScale[ri * 4 + 2] = baseSz * (0.9 + Math.random() * 0.40);
      mScale[ri * 4 + 3] = Math.random() * Math.PI * 2;
      mCluster[ri] = cRank;

      dummy.position.set(0, 0, 0);
      dummy.updateMatrix();
      matrixMesh.setMatrixAt(ri, dummy.matrix);
      ri++;
    }
  }
  // Additional craggy rocky outcrops & boulders embedded across the bare cave walls for real 3D relief
  for (let w = 0; w < wallRockCount; w++) {
    const ang = Math.random() * Math.PI * 2;
    const zBase = -480 + (w / wallRockCount) * 510 + (Math.random() - 0.5) * 18.0;
    const baseSz = 2.6 + Math.pow(Math.random(), 1.2) * 4.4;
    mAnchor[ri * 4] = ang;
    mAnchor[ri * 4 + 1] = zBase;
    mAnchor[ri * 4 + 2] = 0.6 + Math.random() * 1.4;
    mAnchor[ri * 4 + 3] = -(1.0 + Math.random() * 100.0); // negative seed marks standalone wall rock (darker bounced light)

    mScale[ri * 4] = baseSz * (0.85 + Math.random() * 0.55);
    mScale[ri * 4 + 1] = baseSz * (0.55 + Math.random() * 0.55);
    mScale[ri * 4 + 2] = baseSz * (0.85 + Math.random() * 0.55);
    mScale[ri * 4 + 3] = Math.random() * Math.PI * 2;
    mCluster[ri] = -1.0;

    dummy.position.set(0, 0, 0);
    dummy.updateMatrix();
    matrixMesh.setMatrixAt(ri, dummy.matrix);
    ri++;
  }
  matRockGeo.setAttribute("aMAnchor", new InstancedBufferAttribute(mAnchor, 4));
  matRockGeo.setAttribute("aMScale", new InstancedBufferAttribute(mScale, 4));
  matRockGeo.setAttribute("aMCluster", new InstancedBufferAttribute(mCluster, 1));

  const matrixMat = new ShaderMaterial({
    transparent: true,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uRockDark: { value: new Color(0.045, 0.038, 0.034) },
      uRockLight: { value: new Color(0.16, 0.135, 0.115) },
      uCrystalTip: { value: new Color(1.18, 1.12, 0.98) },
      uCrystalSpec: { value: new Color(1.95, 1.82, 1.55) },
      uMistCol: { value: new Color(0.18, 0.16, 0.14) },
      uCoreCol: { value: new Color(1.45, 1.15, 0.78) },
      uCorridorRad: { value: 1.0 },
      uLayoutMode: { value: 0.0 },
      uAngleShift: { value: 0.0 },
      uClusterDensity: { value: 0.85 },
      uRockNormal: { value: caveMaps.normalMap },
      uRockDetail: { value: caveMaps.detailMap },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aMAnchor;
      attribute vec4 aMScale;
      attribute float aMCluster;
      uniform float uTravelZ;
      uniform float uCorridorRad;
      uniform float uLayoutMode;
      uniform float uAngleShift;
      uniform float uClusterDensity;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vNormal;
      varying float vSeed;
      ${NOISE_GLSL}
      ${CAVE_RADIUS_GLSL}

      void main() {
        if (aMCluster > uClusterDensity) {
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        float z = mod(aMAnchor.y + uTravelZ + 480.0, 510.0) - 480.0;
        float wz = z - uTravelZ;
        float bendX = sin(wz * 0.0085) * 4.5;
        float bendY = cos(wz * 0.0072) * 2.5;

        float ang = aMCluster >= 0.0 ? remapCrystalAngle(aMAnchor.x, uLayoutMode, uAngleShift) : (aMAnchor.x + uAngleShift);
        float caveR = evalCaveRadius(ang, wz, uCorridorRad) + aMAnchor.z;
        vec2 xy = vec2(cos(ang) * caveR + bendX, sin(ang) * caveR + bendY);

        vec3 up = normalize(vec3(-cos(ang), -sin(ang), 0.0));
        vec3 side = normalize(cross(up, vec3(0.0, 0.0, 1.0) + vec3(0.01, 0.0, 0.0)));
        vec3 fwd = cross(side, up);

        float cr = cos(aMScale.w), sr = sin(aMScale.w);
        vec3 sp = position * aMScale.xyz;
        vec3 rp = vec3(sp.x * cr - sp.z * sr, sp.y, sp.x * sr + sp.z * cr);
        vec3 rn = vec3(normal.x * cr - normal.z * sr, normal.y, normal.x * sr + normal.z * cr);

        vec3 localP = side * rp.x + up * rp.y + fwd * rp.z;
        vec3 localN = normalize(side * rn.x + up * rn.y + fwd * rn.z);

        vWorldPos = vec3(xy, z) + localP;
        vObjPos = sp;
        vNormal = localN;
        vSeed = aMAnchor.w;
        gl_Position = projectionMatrix * viewMatrix * vec4(vWorldPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uRockDark;
      uniform vec3 uRockLight;
      uniform vec3 uCrystalTip;
      uniform vec3 uCrystalSpec;
      uniform vec3 uMistCol;
      uniform vec3 uCoreCol;
      uniform sampler2D uRockNormal;
      uniform sampler2D uRockDetail;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vNormal;
      varying float vSeed;
      ${NOISE_GLSL}

      vec3 sampleTriNormal(vec3 p, vec3 baseN, float sc) {
        vec3 w = pow(abs(baseN), vec3(4.0));
        w /= max(w.x + w.y + w.z, 0.001);
        vec3 tX = texture2D(uRockNormal, p.zy * sc).xyz * 2.0 - 1.0;
        vec3 tY = texture2D(uRockNormal, p.xz * sc).xyz * 2.0 - 1.0;
        vec3 tZ = texture2D(uRockNormal, p.xy * sc).xyz * 2.0 - 1.0;
        return normalize(baseN + vec3(0.0, tX.y, tX.x) * w.x + vec3(tY.x, 0.0, tY.y) * w.y + vec3(tZ.x, tZ.y, 0.0) * w.z);
      }

      vec4 sampleTriDetail(vec3 p, vec3 baseN, float sc) {
        vec3 w = pow(abs(baseN), vec3(4.0));
        w /= max(w.x + w.y + w.z, 0.001);
        return texture2D(uRockDetail, p.zy * sc) * w.x + texture2D(uRockDetail, p.xz * sc) * w.y + texture2D(uRockDetail, p.xy * sc) * w.z;
      }

      void main() {
        float farAlpha = smoothstep(-478.0, -395.0, vWorldPos.z);
        if (farAlpha < 0.005) discard;

        vec3 baseN = normalize(vNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 tp = vObjPos + vec3(vSeed * 3.1);

        vec4 det = sampleTriDetail(tp, baseN, 0.14);
        vec3 N = normalize(mix(baseN, sampleTriNormal(tp, baseN, 0.14), 0.72));
        float ao = det.g;
        float cav = det.r;

        // Craggy mineral host rock + pale crystalline druzy crust (stronger on crystal collars, darker on standalone wall rocks)
        float isCollar = step(0.0, vSeed);
        vec3 albedo = mix(uRockDark, uRockLight * 1.15, smoothstep(0.18, 0.82, cav)) * (0.45 + 0.65 * ao);
        float crust = smoothstep(0.15, 0.75, vObjPos.y * 0.28 + cav * 0.45) * isCollar;
        albedo = mix(albedo, uCrystalTip * 0.42, crust * 0.45);

        // Crystal collars catch direct local crystal illumination; standalone wall rocks sit in moody bounced light!
        vec3 inDir = normalize(vec3(-vWorldPos.x, -vWorldPos.y, 0.0));
        float ndl = max(dot(N, inDir), 0.0);
        float wrap = clamp(dot(N, inDir) * 0.45 + 0.55, 0.0, 1.0);
        vec3 H = normalize(inDir + V);
        float lightScale = mix(0.26, 1.0, isCollar);
        float druzySpark = pow(max(dot(N, H), 0.0), 56.0) * smoothstep(0.62, 0.96, det.b) * (0.4 + 0.6 * crust) * isCollar;

        vec3 col = albedo * (uMistCol * 0.16 + uCrystalTip * (0.38 * wrap + 0.95 * ndl) * lightScale) * (0.38 + 0.62 * ao);
        col += uCrystalSpec * druzySpark * 1.45;

        float dist = length(vWorldPos - cameraPosition);
        float fog = smoothstep(95.0, 445.0, dist);
        float coreAlign = max(dot(normalize(vWorldPos - cameraPosition), vec3(0.0, 0.02, -1.0)), 0.0);
        vec3 fogCol = uMistCol * 0.22 + uCoreCol * 0.22 * pow(coreAlign, 3.0);
        col = mix(col, fogCol, fog);
        gl_FragColor = vec4(col, farAlpha);
      }
    `,
  });
  matrixMesh.material = matrixMat;
  scene.add(matrixMesh);

  // 4. Delicate Subterranean Crystal-Dust Glints
  const motes = createStreakField({
    count: 200,
    rMin: 3.0,
    rMax: 22,
    baseLength: 2.0,
    baseWidth: 0.08,
    goldRatio: 0.5,
    speedScale: 1.05,
  });
  motes.mesh.renderOrder = 3;
  scene.add(motes.mesh);

  return {
    name: "crystal",
    label: "Crystal Cavern",
    scene,
    applyVariation({ palette, dist, seed }) {
      const rnd = seed != null;
      const crystalBase = dist.crystalBase ? new Color(...dist.crystalBase) : palette.primary.clone().multiplyScalar(0.5);
      const crystalTip = dist.crystalTip ? new Color(...dist.crystalTip) : palette.secondary.clone();
      const crystalSpec = dist.crystalSpec ? new Color(...dist.crystalSpec) : palette.accentHot.clone();
      const rockDark = dist.rockDark ? new Color(...dist.rockDark) : new Color(0.03, 0.03, 0.04);
      const rockLight = dist.rockLight ? new Color(...dist.rockLight) : new Color(0.12, 0.11, 0.12);
      const mistCol = dist.mistCol ? new Color(...dist.mistCol) : palette.bg.clone().multiplyScalar(2.0);
      const coreCol = dist.coreCol ? new Color(...dist.coreCol) : palette.accent.clone();

      skyMat.uniforms.uMistCol.value.copy(mistCol);
      skyMat.uniforms.uCoreCol.value.copy(coreCol);
      skyMat.uniforms.uAccent.value.copy(palette.accent);

      const layoutMode = rnd ? Math.floor(Math.random() * 4) : (dist.layoutMode ?? 0);
      const angleShift = Math.random() * Math.PI * 2;
      const baseDens = dist.clusterDensity ?? 0.85;
      const clusterDensity = Math.max(0.32, Math.min(1.0, baseDens + (Math.random() - 0.5) * 0.24));
      const crystalThick = (dist.crystalThick ?? 1.0) * (0.85 + Math.random() * 0.30);
      const corridorRad = (dist.corridorRad ?? 1.0) * (rnd ? 0.86 + Math.random() * 0.30 : 1.0);

      caveMat.uniforms.uAccent.value.copy(palette.accent);
      caveMat.uniforms.uRockDark.value.copy(rockDark);
      caveMat.uniforms.uRockLight.value.copy(rockLight);
      caveMat.uniforms.uCrystalTip.value.copy(crystalTip);
      caveMat.uniforms.uMistCol.value.copy(mistCol);
      caveMat.uniforms.uCoreCol.value.copy(coreCol);
      caveMat.uniforms.uCorridorRad.value = corridorRad;
      caveMat.uniforms.uLayoutMode.value = layoutMode;
      caveMat.uniforms.uAngleShift.value = angleShift;
      caveMat.uniforms.uClusterDensity.value = clusterDensity;

      crystalMat.uniforms.uAccent.value.copy(palette.accent);
      crystalMat.uniforms.uCrystalBase.value.copy(crystalBase);
      crystalMat.uniforms.uCrystalTip.value.copy(crystalTip);
      crystalMat.uniforms.uCrystalSpec.value.copy(crystalSpec);
      crystalMat.uniforms.uMistCol.value.copy(mistCol);
      crystalMat.uniforms.uCoreCol.value.copy(coreCol);
      crystalMat.uniforms.uCrystalScale.value = (dist.crystalScale ?? 1.08) * (0.88 + Math.random() * 0.26);
      crystalMat.uniforms.uCrystalThick.value = crystalThick;
      crystalMat.uniforms.uCorridorRad.value = corridorRad;
      crystalMat.uniforms.uFacetGlow.value = (dist.facetGlow ?? 1.0) * (rnd ? 0.80 + Math.random() * 0.44 : 1.0);
      crystalMat.uniforms.uLayoutMode.value = layoutMode;
      crystalMat.uniforms.uAngleShift.value = angleShift;
      crystalMat.uniforms.uClusterDensity.value = clusterDensity;

      matrixMat.uniforms.uAccent.value.copy(palette.accent);
      matrixMat.uniforms.uRockDark.value.copy(rockDark);
      matrixMat.uniforms.uRockLight.value.copy(rockLight);
      matrixMat.uniforms.uCrystalTip.value.copy(crystalTip);
      matrixMat.uniforms.uCrystalSpec.value.copy(crystalSpec);
      matrixMat.uniforms.uMistCol.value.copy(mistCol);
      matrixMat.uniforms.uCoreCol.value.copy(coreCol);
      matrixMat.uniforms.uCorridorRad.value = corridorRad;
      matrixMat.uniforms.uLayoutMode.value = layoutMode;
      matrixMat.uniforms.uAngleShift.value = angleShift;
      matrixMat.uniforms.uClusterDensity.value = clusterDensity;

      motes.material.uniforms.uWarmColor.value.copy(coreCol).multiplyScalar(0.65);
      motes.material.uniforms.uCoolColor.value.copy(crystalTip).multiplyScalar(0.75);
    },
    update(ctx) {
      sky.position.copy(ctx.camPos);
      skyMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      skyMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      caveMat.uniforms.uTime.value = ctx.time;
      caveMat.uniforms.uTravelZ.value = ctx.travelZ;
      caveMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      caveMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      crystalMat.uniforms.uTime.value = ctx.time;
      crystalMat.uniforms.uTravelZ.value = ctx.travelZ;
      crystalMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      crystalMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      matrixMat.uniforms.uTime.value = ctx.time;
      matrixMat.uniforms.uTravelZ.value = ctx.travelZ;
      matrixMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      matrixMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      motes.material.uniforms.uTime.value = ctx.time;
      motes.material.uniforms.uTravelZ.value = ctx.travelZ;
      motes.material.uniforms.uBoost.value = ctx.boost;
      motes.material.uniforms.uPortalPos.value.copy(ctx.portalPos);
      motes.material.uniforms.uPortalOpen.value = ctx.portalOpen;
    },
  };
}

export function createExtraWorlds(NOISE_GLSL, createStreakField, helpers = {}) {
  return [
    createCloudSpiresWorld(NOISE_GLSL, createStreakField, helpers),
    createMountainPeaksWorld(NOISE_GLSL, createStreakField),
    createDesertDunesWorld(NOISE_GLSL, createStreakField),
    createCrystalCavernWorld(NOISE_GLSL, createStreakField),
    createVolcanicRiftWorld(NOISE_GLSL, createStreakField),
    createMirrorGridWorld(createStreakField),
  ];
}
