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
      varying float vTowerH;

      mat3 rotY(float a) { float c = cos(a), s = sin(a); return mat3(c,0,-s, 0,1,0, s,0,c); }
      mat3 rotZ(float a) { float c = cos(a), s = sin(a); return mat3(c,s,0, -s,c,0, 0,0,1); }

      void main() {
        float z = mod(aSpirePos.z + uTravelZ + 520.0, 548.0) - 520.0;
        vFarAlpha = smoothstep(-518.0, -400.0, z);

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
      varying float vTowerH;
      ${NOISE_GLSL}
      ${SEA_CLOUD_GLSL}

      void main() {
        if (vFarAlpha < 0.005) discard;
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
          float aaX = fwidth(vUv.x) + 1e-4;
          float aaY = fwidth(vObjPos.y) + 1e-3;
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
        col = mix(col, hazeCol * hazeShade, fog * 0.92);
        // Traffic lights glow through the mist and haze instead of being washed out with the tower
        vec3 lanes = laneGlow * 1.8 * (1.0 - fog * 0.6);

        // Transmittance of the cloud sea in front of this fragment, with the same density as the sky's cloud sea
        float cloudT = 1.0;
        float yTop = uCloudY + 12.0;
        float yBot = uCloudY - 34.0;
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
                cloudT *= 1.0 - a;
              }
            }
          }
        }
        // Below the deck there is nothing but cloud
        cloudT *= smoothstep(yBot - 40.0, yBot + 4.0, vWorldPos.y);
        // The sky behind already holds the cloud sea, so the cloud in front is shown by letting it through
        // (alpha = transmittance); lane lights glow through more than the tower, like warning lights in fog
        float lightT = pow(cloudT, 0.45);
        float a = cloudT * vFarAlpha;
        if (a < 0.003 && lightT < 0.01) discard;
        vec3 premul = col * a + lanes * lightT * vFarAlpha;
        gl_FragColor = vec4(premul / max(a, 1e-3), a);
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
  const anchorFn = bridgeVS.slice(bridgeVS.indexOf("      vec3 towerAnchor("), bridgeVS.indexOf("      void main() {"));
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
        float farAppear = smoothstep(-518.0, -400.0, min(pA.z, pB.z));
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
        float appear = smoothstep(-518.0, -400.0, z) * (1.0 - smoothstep(-15.0, 12.0, z));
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
      shaftMat.uniforms.uShafts.value = ctx.isPreview ? 0.0 : 1.0;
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
// WORLD 6: MOUNTAIN PEAKS (Photorealistic Eroded Alpine Canyon, Glacial River & Volumetric Sky)
// ---------------------------------------------------------------------------
function createMountainPeaksWorld(NOISE_GLSL, createStreakField) {
  const scene = new Scene();

  // 1. Volumetric Alpine Sky with Curved Planetary Cumulus Clouds, Alpenglow Sun & Optional Stars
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
      uSunDir: { value: new Vector3(0.48, 0.17, -0.86).normalize() },
      uSunCol: { value: new Color(2.65, 1.48, 0.78) },
      uSkyZenith: { value: new Color(0.04, 0.11, 0.28) },
      uSkyHorizon: { value: new Color(0.76, 0.46, 0.32) },
      uCloudDark: { value: new Color(0.16, 0.18, 0.30) },
      uCloudCover: { value: 0.46 },
      uStarVis: { value: 0.0 },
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
      uniform float uStarVis;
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
            float dt = (t1 - t0) / float(STEPS);
            float phase = mix(hgPhase(dot(d, uSunDir), -0.25), hgPhase(dot(d, uSunDir), 0.72), 0.68) * 3.8 + 0.36;
            vec3 accum = vec3(0.0);
            float trans = 1.0;
            for (int i = 0; i < STEPS; i++) {
              if (trans < 0.03) break;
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

  // 2. High-Resolution Eroded Alpine Canyon Terrain (smooth procedural normals — ZERO flat triangle faceting!)
  //    Shared heightfield math in vertex & fragment so normals are 100% smooth + micro-detailed with granite strata,
  //    talus scree, alpine pine treeline, snowfields, blue glacier ice, and a reflective valley meltwater river!
  // Path / river / holloway footprint along the winding valley centre; also evaluated per fragment for crisp edges
  const CORRIDOR_GLSL = /* glsl */ `
    float corridorCenter(float wz) { return sin(wz * 0.015) * 11.5 + cos(wz * 0.032 + 1.2) * 4.2; }
    float corridorMask(vec2 wuv, float canyonWidth, float riverAmt, float floorMode) {
      float dx = abs(wuv.x - corridorCenter(wuv.y)) / max(canyonWidth, 0.5);
      float riverW = (6.2 + vnoise2(wuv * 0.022) * 7.2) * max(riverAmt, 0.65);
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
    float ridgedMtn(vec2 p) {
      float v = 0.0;
      float a = 0.54;
      float weight = 1.0;
      mat2 r = mat2(0.80, -0.60, 0.60, 0.80);
      for (int i = 0; i < 3; i++) {
        float n = 1.0 - abs(vnoise2(p) * 2.0 - 1.0);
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

    float evalPeakHeight(vec2 wuv, float zLocal, float peakHeight, float canyonWidth, float riverAmt, float floorMode, out float riverMask) {
      // Natural winding alpine gorge centerline with organic S-bends (1-octave vnoise2 for smooth macro masks!)
      float riverCenter = sin(wuv.y * 0.015) * 11.5 + cos(wuv.y * 0.032 + 1.2) * 4.2;
      float dx = abs(wuv.x - riverCenter) / max(canyonWidth, 0.5);
      riverMask = corridorMask(wuv, canyonWidth, riverAmt, floorMode);

      // Interlocking mountain spurs & perpendicular side-gullies (smooth cross-valley phase shift — zero x=0 seam!)
      float sideCut = smoothstep(0.28, 0.76, vnoise2(vec2(wuv.x * 0.015, wuv.y * 0.026 + mix(1.3, 5.1, smoothstep(-18.0, 18.0, wuv.x)))));
      float canyonMask = smoothstep(9.5, 56.0, dx) * (0.48 + 0.68 * sideCut);
      float outerRange = smoothstep(38.0, 140.0, dx);
      float safeCorridor = smoothstep(11.0, 26.0, abs(wuv.x));

      // Multi-scale eroded ridged multifractal peaks (fast 1-octave warp + 4-oct primary + 2-oct secondary)
      float mtn = 0.0;
      if (canyonMask > 0.001 || outerRange > 0.001) {
        vec2 warp = vec2(vnoise2(wuv * 0.010 + vec2(3.1, 1.7)), vnoise2(wuv * 0.010 + vec2(7.4, 5.2))) * 16.0;
        float primary = ridgedMtn((wuv + warp) * 0.012);
        float secondary = ridgedMtn2(wuv * 0.028 + vec2(12.3, -4.7)) * 0.38;
        mtn = (primary * 68.0 + secondary * 26.0) * peakHeight * (canyonMask * 0.85 + outerRange * 0.52) * (0.18 + 0.82 * safeCorridor);
      }

      // Valley floor gravel bars & gentle glacial moraine undulations
      float bumpDamp = floorMode < 0.5 ? 0.92 : (floorMode < 1.5 ? 0.28 : (floorMode < 2.5 ? 0.12 : 0.22));
      float floorBump = (vnoise2(wuv * 0.038) * 0.68 + vnoise2(wuv * 0.082) * 0.32) * 3.4 * (1.0 - riverMask * bumpDamp);
      float y = -11.8 + (mtn + floorBump);

      if (floorMode < 0.5) {
        // River (0): carved submerged riverbed + braided gravel islands
        y -= smoothstep(0.0, 0.85, riverMask) * 2.8;
        if (riverMask > 0.25) {
          float islNoise = vnoise2(vec2((wuv.x - riverCenter) * 0.085, wuv.y * 0.026) + vec2(4.7, 9.2));
          float islS = smoothstep(0.54, 0.84, islNoise);
          float island = islS * sqrt(islS) * smoothstep(0.28, 0.78, riverMask);
          y += island * 5.8;
        }
      } else if (floorMode < 1.5) {
        // Dry Riverbed (1): rolling dry wash with sculpted cobble bars, gravel mounds & uneven flood channels
        float cobbleMounds = (vnoise2(vec2((wuv.x - riverCenter) * 0.14, wuv.y * 0.065)) - 0.5) * 1.65;
        float subChannel = smoothstep(0.55, 0.95, riverMask) * (0.5 + 0.5 * sin(wuv.y * 0.05 + vnoise2(wuv * 0.04) * 4.0));
        y -= smoothstep(0.0, 0.85, riverMask) * 2.2;
        y += (cobbleMounds - subChannel * 0.75) * smoothstep(0.15, 0.80, riverMask);
      } else if (floorMode < 2.5) {
        // Winding Mountain Path (2): shallow worn footpath following natural valley swells + subtle rocky undulation
        float trailRough = (vnoise2(wuv * 0.14) - 0.5) * 0.55;
        y += (trailRough - 0.28) * smoothstep(0.10, 0.88, riverMask);
      } else {
        // Holloway (3): softly rounded, century-eroded sunken U-trough rolling over natural terrain with uneven ruts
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

  // Procedural seamless 512x512 tileable rock/granite normal map + detail/AO/roughness map (hardware mipmapped!)
  function createRockDetailMaps(size = 256) {
    const hBuf = new Float32Array(size * size);
    // Periodic integer hash for 100% seamless tiling at every octave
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
        // Multi-angle fractured granite facets, angular cleavage planes & gritty grain (ZERO horizontal banding!)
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

        // Detail map: R = rock cavity/albedo micro-variation, G = crevice AO, B = fine mineral sparkle/grit, A = height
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

  // Hardware-mipmapped seamless 256x256 organic flowing river ripple normal map (ZERO sine-grid/checkerboard!)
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
        // Domain-warped organic water surface ripples elongated slightly across current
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
  // Keep Z strictly uniform (dz = 660/160) so vertex shader can snap Z to world grid (ZERO peak swimming!),
  // and gently concentrate X toward the valley floor (~1.5m on banks while keeping outer mountain peaks crisp)
  {
    const pos = terrGeo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const ux = pos.getX(i) / 470.0;
      const wx = Math.sign(ux) * (Math.abs(ux) * 0.55 + Math.pow(Math.abs(ux), 2.0) * 0.45) * 470.0;
      pos.setX(i, wx);
    }
    pos.needsUpdate = true;
  }
  const terrMat = new ShaderMaterial({
    transparent: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSunDir: { value: new Vector3(0.48, 0.17, -0.86).normalize() },
      uSunCol: { value: new Color(2.65, 1.48, 0.78) },
      uSkyZenith: { value: new Color(0.04, 0.11, 0.28) },
      uSkyHorizon: { value: new Color(0.76, 0.46, 0.32) },
      uCloudDark: { value: new Color(0.16, 0.18, 0.30) },
      uCloudCover: { value: 0.46 },
      uValleyMist: { value: 1.05 },
      uPeakHeight: { value: 1.12 },
      uCanyonWidth: { value: 1.0 },
      uRiverAmt: { value: 1.0 },
      uFloorMode: { value: 0.0 },
      uSnowLine: { value: 0.42 },
      uTreeAmt: { value: 0.85 },
      uGrassCol: { value: new Color(0.2, 0.18, 0.12) },
      uRockNormal: { value: rockMaps.normalMap },
      uRockDetail: { value: rockMaps.detailMap },
      uClipBelow: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      uniform float uTravelZ;
      uniform vec3 uSunDir;
      uniform float uPeakHeight;
      uniform float uCanyonWidth;
      uniform float uRiverAmt;
      uniform float uFloorMode;
      uniform float uClipBelow;
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying float vRiver;
      varying vec3 vBaseN;
      varying float vTerrShadow;
      ${NOISE_GLSL}
      ${MOUNTAIN_HEIGHT_GLSL}

      void main() {
        const float cellZ = 660.0 / 190.0;
        float zFrac = mod(uTravelZ, cellZ);
        vec3 p = position;
        p.z += zFrac - 300.0;
        vec2 wuv = vec2(p.x, p.z - uTravelZ);

        float riverMask, rX, rZ, rSun;
        float hC = evalPeakHeight(wuv, p.z, uPeakHeight, uCanyonWidth, uRiverAmt, uFloorMode, riverMask);
        p.y = hC;

        // Compute smooth finite-difference base normal & macro ridge self-shadow in vertex shader (0 heightfield calls per fragment!)
        float eps = 0.85 + max(-p.z, 0.0) * 0.002;
        float hX = evalPeakHeight(wuv + vec2(eps, 0.0), p.z, uPeakHeight, uCanyonWidth, uRiverAmt, uFloorMode, rX);
        float hZ = evalPeakHeight(wuv + vec2(0.0, eps), p.z, uPeakHeight, uCanyonWidth, uRiverAmt, uFloorMode, rZ);
        vec3 baseN = normalize(vec3(hC - hX, eps, hC - hZ));

        float tShadow = 0.55;
        if (uClipBelow < 0.5) {
          tShadow = 0.0;
          if (dot(baseN, uSunDir) > -0.15) {
            float hSun = evalPeakHeight(wuv + uSunDir.xz * 22.0, p.z, uPeakHeight, uCanyonWidth, uRiverAmt, uFloorMode, rSun);
            tShadow = smoothstep(-6.0, 9.0, (hC + uSunDir.y * 22.0) - hSun);
          }
        }

        vWuv = wuv;
        vRiver = riverMask;
        vBaseN = baseN;
        vTerrShadow = tShadow;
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
      uniform sampler2D uRockNormal;
      uniform sampler2D uRockDetail;
      uniform float uClipBelow;
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying float vRiver;
      varying vec3 vBaseN;
      varying float vTerrShadow;
      ${NOISE_GLSL}
      ${CORRIDOR_GLSL}
      ${NEAR_GLSL}

      // Fine relief: ribs running down the slope on rock, gentle hummocks on flat ground
      float erosionDetail(vec2 q, float slope) {
        // Valley walls fall toward the valley (along x), so ribs and rills are long in x and narrow in z
        float rib = 1.0 - abs(vnoise2(vec2(q.x * 0.14, q.y * 0.5)) * 2.0 - 1.0);
        float rill = 1.0 - abs(vnoise2(vec2(q.x * 0.4, q.y * 1.5) + 7.0) * 2.0 - 1.0);
        float grain = vnoise2(q * 3.1) * 0.5 + vnoise2(q * 7.7) * 0.5;
        float hummock = vnoise2(q * 0.9) * 0.6 + vnoise2(q * 2.7) * 0.4;
        float rocky = smoothstep(0.12, 0.42, slope);
        return mix(hummock * 0.12, rib * rib * 0.3 + rill * rill * 0.1 + grain * 0.04, rocky);
      }

      // Triplanar whiteout-blended normal map sampling (zero UV stretching on vertical cliffs!)
      vec3 sampleTriplanarNormal(vec3 p, vec3 baseN, float scale) {
        vec3 w = pow(abs(baseN), vec3(4.0));
        w /= max(w.x + w.y + w.z, 0.001);
        vec3 tX = texture2D(uRockNormal, p.zy * scale).xyz * 2.0 - 1.0;
        vec3 tY = texture2D(uRockNormal, p.xz * scale).xyz * 2.0 - 1.0;
        vec3 tZ = texture2D(uRockNormal, p.xy * scale).xyz * 2.0 - 1.0;
        // Swizzle tangent normals into world space per projection axis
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

      // 3D volumetric valley fog density (billowing sunlit mist banks drifting through the gorge & lower slopes)
      float sampleValleyFog(vec3 p, float t, float travelZ, float mistAmt) {
        float fogTop = -12.0 + 23.5 * mistAmt;
        if (p.y > fogTop) return 0.0;
        float hFrac = clamp((p.y + 13.5) / max(fogTop + 13.5, 1.0), 0.0, 1.0);
        vec3 fp = vec3(p.x * 0.016 + t * 0.024, p.y * 0.068, (p.z - travelZ) * 0.016);
        float n1 = fbm3(fp);
        float n2 = vnoise3(fp * 2.3 + vec3(n1 * 1.2, 0.0, -n1 * 0.9));
        float banks = smoothstep(0.24, 0.80, n1 * 0.62 + n2 * 0.38);
        // Thickest over the valley floor & river bends, wispy volumetric tendrils curling up canyon walls
        float heightFade = pow(1.0 - hFrac, 1.35);
        return banks * heightFade * mistAmt;
      }

      void main() {
        // Exact planar clip right at the flat water surface (y = -12.0) during reflection pass (2cm overlap = zero gap!)
        if (uClipBelow > 0.5 && vWorldPos.y < -12.02) discard;
        #ifdef NEAR_PATCH
          if (nearInside(vWorldPos.xz) < 0.0) discard;
        #else
          if (nearInside(vWorldPos.xz) >= 0.0) discard;
        #endif
        vec3 V = normalize(cameraPosition - vWorldPos);
        float dist = length(vWorldPos.xz - cameraPosition.xz);

        // Smooth vertex-evaluated heightfield normal (triplanar normal maps add all micro-detail!)
        vec3 baseN = normalize(vBaseN);
        // Corridor footprint per pixel, with a fine ragged edge (the vertex value is too coarse for a crisp path)
        float edgeJit = (vnoise2(vWuv * 1.7) - 0.5) * 0.18 + (vnoise2(vWuv * 5.3) - 0.5) * 0.08;
        float corridor = clamp(corridorMask(vWuv, uCanyonWidth, uRiverAmt, uFloorMode) + edgeJit, 0.0, 1.0);

        float elev = clamp((vWorldPos.y + 12.8) / max(52.0 * uPeakHeight, 1.0), 0.0, 1.0);
        float slope = 1.0 - baseN.y; // 0 = flat ledge, 1 = vertical cliff

        // World-locked triplanar hardware-mipmapped normal & detail maps (skip fine detail pass beyond 165m!)
        vec3 tp = vec3(vWuv.x, vWorldPos.y, vWuv.y);
        vec4 detMacro = sampleTriplanarDetail(tp, baseN, 0.024);
        vec3 nMacro = sampleTriplanarNormal(tp, baseN, 0.024);
        vec4 detFine = detMacro;
        vec3 nFine = nMacro;
        if (uClipBelow < 0.5 && dist < 165.0) {
          // Two differently scaled and offset copies blended by a slow noise, so the tile never repeats visibly
          float tileMix = smoothstep(0.3, 0.7, vnoise2(vWuv * 0.035));
          detFine = mix(sampleTriplanarDetail(tp, baseN, 0.095), sampleTriplanarDetail(tp + 37.0, baseN, 0.071), tileMix);
          nFine = normalize(mix(sampleTriplanarNormal(tp, baseN, 0.095), sampleTriplanarNormal(tp + 37.0, baseN, 0.071), tileMix));
        }
        vec3 N = normalize(mix(baseN, normalize(nMacro * 0.3 + nFine * 0.7), 0.3 + 0.5 * slope));
        // Per-pixel erosion relief near the camera: rock ribs and rills on slopes, small hummocks on the ground
        float detailFade = 1.0 - smoothstep(60.0, 160.0, dist);
        if (detailFade > 0.0 && uClipBelow < 0.5) {
          vec2 q = vWuv + vec2(0.0, vWorldPos.y * 0.6);
          float e = 0.12;
          float d0 = erosionDetail(q, slope);
          float dX = erosionDetail(q + vec2(e, 0.0), slope);
          float dZ = erosionDetail(q + vec2(0.0, e), slope);
          vec3 grad = vec3(dX - d0, 0.0, dZ - d0) / e;
          N = normalize(N - (grad - N * dot(grad, N)) * detailFade);
        }

        // Organic fractured alpine granite geology (fast LUT vnoise3 + detail maps, zero redundant fbm3!)
        float macroRock = detMacro.b;
        float bedNoise = vnoise3(vec3(vWuv.x * 0.022, vWorldPos.y * 0.14 + macroRock * 2.2, vWuv.y * 0.022));
        float chutes = vnoise2(vec2(vWuv.x * 0.11 + vWuv.y * 0.11, vWorldPos.y * 0.045));
        float detailCav = detMacro.r * 0.52 + detFine.r * 0.48;
        float detailAO = detMacro.g * 0.58 + detFine.g * 0.42;
        float fineGrit = detFine.b;

        // 1. Fractured Alpine Granite / Basalt Cliff Rock Albedo driven by detail & cavity maps
        vec3 darkBasalt = vec3(0.042, 0.050, 0.064);
        vec3 warmGranite = vec3(0.21, 0.195, 0.182);
        vec3 paleGranite = vec3(0.37, 0.36, 0.345);
        // Rock contrast fades on gentle ground, where the surface is soil and turf rather than bare stone
        float rocky = smoothstep(0.12, 0.42, slope);
        float rockMix = smoothstep(0.2, 0.85, bedNoise * 0.7 + detailCav * mix(0.08, 0.2, rocky));
        vec3 rockCol = mix(darkBasalt, warmGranite, mix(0.55 + (rockMix - 0.5) * 0.35, rockMix, rocky));
        rockCol = mix(rockCol, paleGranite, smoothstep(0.54, 0.86, macroRock) * 0.52);
        rockCol *= (0.7 + 0.38 * detailAO) * (0.86 + 0.2 * fineGrit) * (0.68 + 0.40 * chutes);

        // 2. Alpine Pine Forest & Dark Moss Bench (lower gentle slopes below snowline)
        float treeZone = smoothstep(0.36, 0.10, elev) * smoothstep(0.44, 0.18, slope) * smoothstep(0.16, 0.0, corridor) * uTreeAmt;
        // Forest seen from far away: trees are far smaller than a texel of the mountains, so they read as dark
        // stippled stands with ragged edges and clearings, never as individual shapes
        float stands = vnoise2(vWuv * 0.09) * 0.6 + vnoise2(vWuv * 0.31) * 0.4;
        float stipple = vnoise2(vWuv * 4.5) * 0.5 + vnoise2(vWuv * 11.0) * 0.5;
        float canopy = smoothstep(0.38, 0.62, stands + (stipple - 0.5) * 0.25);
        vec3 pineCol = mix(vec3(0.012, 0.022, 0.018), vec3(0.035, 0.055, 0.04), stipple);
        vec3 albedo = mix(rockCol, pineCol, treeZone * canopy);
        // Gentle ground: fine dry turf and soil, low contrast, its detail at a small scale
        float turfN = vnoise2(vWuv * 2.3) * 0.5 + vnoise2(vWuv * 6.7) * 0.3 + fineGrit * 0.2;
        vec3 turf = uGrassCol * mix(0.65, 1.2, turfN);
        albedo = mix(albedo, turf, (1.0 - rocky) * smoothstep(0.32, 0.12, elev) * (1.0 - treeZone * canopy) * 0.85);

        // 2b. Valley floor surface archetypes (1: dry cobble riverbed, 2: packed dirt mountain path, 3: sunken mossy holloway)
        float hollowayAO = 1.0;
        if (uFloorMode > 0.5 && uFloorMode < 1.5) {
          // Dry Riverbed: sun-bleached pale river cobbles, braided gravel bars & darker dry silt wash in the center
          float bedMask = smoothstep(0.08, 0.55, corridor);
          float cobble = vnoise2(vWuv * 1.45) * 0.55 + detFine.r * 0.45;
          float braid = fbm2(vec2(vWuv.x * 0.16, vWuv.y * 0.045));
          vec3 dryCobble = mix(vec3(0.32, 0.30, 0.27), vec3(0.58, 0.54, 0.48), smoothstep(0.22, 0.78, cobble * 0.65 + braid * 0.35));
          float dryWash = smoothstep(0.62, 0.96, corridor) * (0.45 + 0.55 * (1.0 - braid));
          dryCobble = mix(dryCobble, vec3(0.22, 0.20, 0.18), dryWash * 0.52);
          albedo = mix(albedo, dryCobble * (0.65 + 0.55 * detailAO), bedMask * 0.92);
        } else if (uFloorMode >= 1.5 && uFloorMode < 2.5) {
          // Winding Mountain Path: compacted ochre-slate trail, subtle worn twin tracks & gravelly verge
          float pathCore = smoothstep(0.28, 0.72, corridor);
          float pathVerge = smoothstep(0.06, 0.38, corridor) * (1.0 - pathCore * 0.6);
          float riverCenterP = sin(vWuv.y * 0.015) * 11.5 + cos(vWuv.y * 0.032 + 1.2) * 4.2;
          float offCenter = abs(vWuv.x - riverCenterP);
          float tracks = smoothstep(0.55, 0.12, abs(offCenter - 0.85)) * pathCore;
          float grit = vnoise2(vWuv * 9.0) * 0.5 + vnoise2(vWuv * 23.0) * 0.3 + fineGrit * 0.2;
          vec3 dirtCol = mix(vec3(0.3, 0.25, 0.19), vec3(0.42, 0.36, 0.27), grit);
          dirtCol = mix(dirtCol, vec3(0.20, 0.16, 0.12), tracks * 0.38);
          vec3 vergeCol = mix(vec3(0.18, 0.20, 0.12), vec3(0.32, 0.29, 0.23), detFine.r);
          albedo = mix(albedo, vergeCol, pathVerge * 0.75);
          albedo = mix(albedo, dirtCol * (0.72 + 0.42 * detailAO), pathCore * 0.94);
        } else if (uFloorMode >= 2.5) {
          // Holloway: deep ancient sunken lane with dark damp flagstones/earth floor & lush mossy earthen embankments
          float riverCenterH = sin(vWuv.y * 0.015) * 11.5 + cos(vWuv.y * 0.032 + 1.2) * 4.2;
          float dxH = abs(vWuv.x - riverCenterH) / max(uCanyonWidth, 0.5);
          float hwFloor = smoothstep(0.48, 0.84, corridor);
          float hwBank = smoothstep(9.5, 4.2, dxH) * (1.0 - hwFloor * 0.85) * smoothstep(0.12, 0.55, slope + 0.18);
          float mossN = vnoise2(vWuv * 0.65) * 0.6 + vnoise2(vWuv * 1.9) * 0.4;
          vec3 earthBank = mix(vec3(0.11, 0.085, 0.06), vec3(0.045, 0.12, 0.042), smoothstep(0.28, 0.72, mossN));
          float flagstone = smoothstep(0.45, 0.78, vnoise2(vWuv * vec2(0.85, 0.55)));
          vec3 laneCol = mix(vec3(0.09, 0.082, 0.072), vec3(0.24, 0.23, 0.21), flagstone * 0.68) * (0.62 + 0.52 * detailAO);
          albedo = mix(albedo, earthBank, hwBank * 0.88);
          albedo = mix(albedo, laneCol, hwFloor * 0.95);
          // Deep shaded enclosure inside the sunken holloway cut
          hollowayAO = 1.0 - smoothstep(0.15, 0.85, corridor) * 0.42;
        }

        // 3. Wind-Swept Alpine Snowfields & Blue Glacial Ice (clings to ridges, ledges & gullies, sheds off sheer walls!)
        float snowSlope = smoothstep(0.76, 0.32, slope + (detailCav - 0.5) * 0.26);
        float snowElev = smoothstep(uSnowLine - 0.14, uSnowLine + 0.20, elev + (chutes - 0.5) * 0.18);
        float snowMask = clamp(snowElev * snowSlope, 0.0, 1.0);
        float iceMask = smoothstep(uSnowLine + 0.16, uSnowLine + 0.45, elev) * smoothstep(0.35, 0.72, slope) * smoothstep(0.55, 0.85, chutes);
        vec3 snowCol = mix(vec3(0.80, 0.86, 0.94), vec3(0.96, 0.97, 0.99), fineGrit * 0.5 + 0.5);
        vec3 glacierCol = vec3(0.28, 0.58, 0.74);
        albedo = mix(albedo, glacierCol, iceMask * 0.65);
        albedo = mix(albedo, snowCol, snowMask);
        // Blend smoothly between chiseled rock normal map and softer snow-draped normal
        N = normalize(mix(N, normalize(mix(baseN, nFine, 0.22)), snowMask * 0.68));

        // Direct sunlight + vertex-evaluated macro ridge self-shadowing + per-fragment drifting cloud shadows
        float ndl = max(dot(N, uSunDir), 0.0);
        float shadow = 0.0;
        if (ndl > 0.015) {
          shadow = vTerrShadow;
          if (uCloudCover > 0.06 && shadow > 0.01) {
            float tC = (190.0 - vWorldPos.y) / max(uSunDir.y, 0.18);
            vec2 cUv = (vWuv + uSunDir.xz * min(tC, 650.0)) * 0.0052 + vec2(uTime * 0.016, 0.0);
            float cRaw = smoothstep(0.28, 0.74, fbm2(cUv + vec2(3.1, -1.9)));
            float cSh = smoothstep(1.0 - uCloudCover * 1.08, 1.0 - uCloudCover * 1.08 + 0.34, cRaw);
            shadow *= (1.0 - cSh * 0.45);
          }
        }
        float lit = ndl * (0.20 + 0.80 * shadow);

        vec3 H = normalize(V + uSunDir);
        float specPow = mix(22.0, 64.0, snowMask + iceMask * 0.8);
        float specStr = mix(0.10, 0.44, snowMask * 0.72 + iceMask);
        float spec = pow(max(dot(N, H), 0.0), specPow) * specStr * (0.25 + 0.75 * shadow);
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.2);

        vec3 skyAmb = mix(uCloudDark * 0.88, uSkyHorizon * 0.52 + uSkyZenith * 0.68, clamp(N.y * 0.55 + 0.45, 0.0, 1.0)) * hollowayAO;
        vec3 col = albedo * (skyAmb * (0.72 + 0.28 * detailAO) + uSunCol * 0.90 * lit * hollowayAO) + uSunCol * spec;
        col += uSkyHorizon * fresnel * (0.14 + 0.22 * snowMask) * hollowayAO;

        // 4. Darkened glistening wet-rock cobble riverbank & spectral underwater absorption (River mode 0 only!)
        if (uFloorMode < 0.5 && uRiverAmt > 0.05) {
          float wetBand = 1.0 - smoothstep(-12.0, -11.15, vWorldPos.y);
          col = mix(col, col * 0.44 + uSkyHorizon * 0.04 * fresnel, wetBand * 0.78);
          if (vWorldPos.y < -12.0) {
            float subDepth = -12.0 - vWorldPos.y;
            col *= exp(-subDepth * vec3(0.85, 0.38, 0.24));
          }
        }

        // Portal bounce light on canyon walls when a portal opens ahead
        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          float pLit = max(dot(N, toP / max(pDist, 0.001)), 0.0);
          float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0011);
          col += albedo * uAccent * 2.8 * pLit * pAtten * uPortalOpen;
        }

        // 5. True 3D Raymarched Volumetric Valley Fog integrated strictly from camera to terrain hit (ZERO billboard clipping!)
        vec3 rd = normalize(vWorldPos - cameraPosition);
        float tHit = length(vWorldPos - cameraPosition);
        float fogTop = -12.0 + 23.5 * uValleyMist;
        float tMaxFog = min(tHit, 480.0);
        float tMinFog = 6.0;
        if (rd.y < -0.001 && cameraPosition.y > fogTop) tMinFog = max(tMinFog, (fogTop - cameraPosition.y) / rd.y);
        else if (rd.y > 0.001 && cameraPosition.y < fogTop) tMaxFog = min(tMaxFog, (fogTop - cameraPosition.y) / rd.y);
        if (uClipBelow > 0.5) {
          // Fast zero-loop analytic valley mist in reflection pass (matches main pass warm haze at 0 raymarch cost!)
          float hAbove = max(vWorldPos.y + 12.0, 0.0);
          float mistFac = clamp(exp(-hAbove / max(11.5 * uValleyMist, 1.0)) * (1.0 - exp(-dist * 0.0085 * uValleyMist)) * 0.85, 0.0, 0.88);
          float sunFwd = pow(max(dot(rd, uSunDir), 0.0), 4.0);
          vec3 fogShadowCol = mix(uCloudDark * 0.92, uSkyHorizon * 0.66, 0.52);
          vec3 fogLitCol = mix(uSkyHorizon * 0.94, uSunCol * 0.55 + uSkyHorizon * 0.60, 0.35 + 0.55 * sunFwd);
          col = mix(col, mix(fogShadowCol, fogLitCol, 0.65), mistFac);
        } else if (tMaxFog > tMinFog + 1.0 && (cameraPosition.y < fogTop || vWorldPos.y < fogTop)) {
          // White-noise offset: the gradient-noise pattern showed as a diagonal hatch in the mist
          float ign = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
          const int FOG_STEPS = 8;
          float fdt = (tMaxFog - tMinFog) / float(FOG_STEPS);
          float sunFwd = pow(max(dot(rd, uSunDir), 0.0), 4.0);
          vec3 fogShadowCol = mix(uCloudDark * 0.92, uSkyHorizon * 0.66, 0.52);
          vec3 fogLitCol = mix(uSkyHorizon * 0.7, uSunCol * 0.4 + uSkyHorizon * 0.45, 0.35 + 0.55 * sunFwd);

          vec3 fogAccum = vec3(0.0);
          float fogTrans = 1.0;
          for (int i = 0; i < FOG_STEPS; i++) {
            if (fogTrans < 0.05) break;
            float ft = tMinFog + (float(i) + ign) * fdt;
            vec3 fp = cameraPosition + rd * ft;
            float fd = sampleValleyFog(fp, uTime, uTravelZ, uValleyMist);
            if (fd > 0.005) {
              float stepA = 1.0 - exp(-fd * 0.011 * fdt);
              float fh = clamp((fp.y + 13.0) / max(fogTop + 13.0, 1.0), 0.0, 1.0);
              vec3 sCol = mix(fogShadowCol, fogLitCol, 0.25 + 0.75 * fh);
              fogAccum += fogTrans * stepA * sCol;
              fogTrans *= (1.0 - stepA);
            }
          }
          col = col * fogTrans + fogAccum;
        }

        // Crisp alpine aerial perspective matching exact skyMat color at ray direction rd (including zenith gradient!)
        // Layered haze: thicker low in the valley, so each range further away stands paler
        float hazeLow = exp(-max(vWorldPos.y + 12.0, 0.0) / 60.0);
        float fog = smoothstep(90.0, 520.0, dist) * mix(0.75, 1.0, hazeLow);
        float skyElev = max(rd.y, 0.0);
        float sunAlign = max(dot(rd, uSunDir), 0.0);
        float horizBand = exp(-abs(rd.y) * 11.0);
        vec3 fogCol = mix(uSkyHorizon, uSkyZenith, pow(clamp(skyElev * 2.0, 0.0, 1.0), 0.56))
                    + mix(uSkyHorizon, uSunCol * 0.45, 0.45 * pow(sunAlign, 2.2)) * horizBand * 0.34
                    + uSunCol * 0.12 * pow(sunAlign, 8.0);
        col = mix(col, fogCol, fog);

        // The far edge of the terrain tile fades out over the giant ranges rather than ending on a hard silhouette
        float edgeFade = 1.0 - smoothstep(470.0, 600.0, length(vWorldPos - cameraPosition));
        if (edgeFade < 0.003) discard;
        gl_FragColor = vec4(col, edgeFade);
      }
    `,
  });
  const terrMesh = new Mesh(terrGeo, terrMat);

  // Fine near mesh: 0.6-unit cells snapped to a world grid (like the coarse mesh), heights from the true heightfield,
  // morphing toward the coarse triangles near its edge
  const NEAR_CELL = 0.6;
  const nearGeo = new PlaneGeometry(120, 132, 200, 220);
  nearGeo.rotateX(-Math.PI / 2);
  const nearMat = new ShaderMaterial({
    transparent: true,
    defines: { NEAR_PATCH: 1 },
    uniforms: terrMat.uniforms,
    vertexShader: /* glsl */ `
      uniform float uTravelZ;
      uniform vec3 uSunDir;
      uniform float uPeakHeight;
      uniform float uCanyonWidth;
      uniform float uRiverAmt;
      uniform float uFloorMode;
      uniform float uClipBelow;
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying float vRiver;
      varying vec3 vBaseN;
      varying float vTerrShadow;
      ${NOISE_GLSL}
      ${MOUNTAIN_HEIGHT_GLSL}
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
      float hAt(vec2 xz) {
        float r;
        return evalPeakHeight(vec2(xz.x, xz.y - uTravelZ), xz.y, uPeakHeight, uCanyonWidth, uRiverAmt, uFloorMode, r);
      }
      // Height of the coarse mesh's triangle under xz (same grid, snapping and diagonal as the PlaneGeometry)
      float coarseHeight(vec2 xz) {
        float zFrac = mod(uTravelZ, COARSE_CELL_Z);
        float kf = (xz.y - (-630.0 + zFrac)) / COARSE_CELL_Z;
        float iy = floor(kf);
        float t = kf - iy;
        float ixf = coarseIx(xz.x);
        float ix = floor(ixf);
        float x0 = coarseX(ix), x1 = coarseX(ix + 1.0);
        float s = clamp((xz.x - x0) / max(x1 - x0, 1e-3), 0.0, 1.0);
        float z0 = -630.0 + iy * COARSE_CELL_Z + zFrac, z1 = z0 + COARSE_CELL_Z;
        float ha = hAt(vec2(x0, z0)), hb = hAt(vec2(x0, z1)), hc = hAt(vec2(x1, z1)), hd = hAt(vec2(x1, z0));
        return s + t <= 1.0 ? ha + (hd - ha) * s + (hb - ha) * t : hc + (hb - hc) * (1.0 - s) + (hd - hc) * (1.0 - t);
      }
      void main() {
        float zFracF = mod(uTravelZ, ${NEAR_CELL.toFixed(2)});
        float xSnap = floor(cameraPosition.x / ${NEAR_CELL.toFixed(2)}) * ${NEAR_CELL.toFixed(2)};
        vec3 p = position;
        p.x += xSnap;
        p.z += zFracF - 45.0;
        vec2 wuv = vec2(p.x, p.z - uTravelZ);
        float riverMask, rX, rZ, rSun;
        float hTrue = evalPeakHeight(wuv, p.z, uPeakHeight, uCanyonWidth, uRiverAmt, uFloorMode, riverMask);
        float edge = nearInside(p.xz);
        float morph = 1.0 - smoothstep(0.0, 18.0, edge);
        float h = morph > 0.001 ? mix(hTrue, coarseHeight(p.xz), morph) : hTrue;
        p.y = h;
        float eps = 0.5;
        float hX = evalPeakHeight(wuv + vec2(eps, 0.0), p.z, uPeakHeight, uCanyonWidth, uRiverAmt, uFloorMode, rX);
        float hZ = evalPeakHeight(wuv + vec2(0.0, eps), p.z, uPeakHeight, uCanyonWidth, uRiverAmt, uFloorMode, rZ);
        vec3 baseN = normalize(vec3(hTrue - hX, eps, hTrue - hZ));
        float tShadow = 0.55;
        if (uClipBelow < 0.5) {
          tShadow = 0.0;
          if (dot(baseN, uSunDir) > -0.15) {
            float hSun = evalPeakHeight(wuv + uSunDir.xz * 22.0, p.z, uPeakHeight, uCanyonWidth, uRiverAmt, uFloorMode, rSun);
            tShadow = smoothstep(-6.0, 9.0, (hTrue + uSunDir.y * 22.0) - hSun);
          }
        }
        vWuv = wuv;
        vRiver = riverMask;
        vBaseN = baseN;
        vTerrShadow = tShadow;
        vWorldPos = p;
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: terrMat.fragmentShader,
  });
  const nearMesh = new Mesh(nearGeo, nearMat);
  nearMesh.frustumCulled = false;
  nearMesh.renderOrder = 1;
  scene.add(nearMesh);
  terrMesh.renderOrder = 1;
  scene.add(terrMesh);

  // 2b. Dedicated Flat Horizontal Water Plane (2 triangles at exact y = -12.0 intersecting the carved riverbed!)
  //     Guarantees sub-pixel watertight shoreline contact with ZERO triangle-warping gap between terrain & reflection!
  const RIVER_Y = -12.0;
  const rtRefl = new WebGLRenderTarget(256, 160, { type: HalfFloatType });
  const riverGeo = new PlaneGeometry(940, 660, 2, 2);
  riverGeo.rotateX(-Math.PI / 2);
  const riverMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSunDir: { value: new Vector3(0.48, 0.17, -0.86).normalize() },
      uSunCol: { value: new Color(2.65, 1.48, 0.78) },
      uSkyZenith: { value: new Color(0.04, 0.11, 0.28) },
      uSkyHorizon: { value: new Color(0.76, 0.46, 0.32) },
      uCloudDark: { value: new Color(0.16, 0.18, 0.30) },
      uCloudCover: { value: 0.46 },
      uValleyMist: { value: 1.05 },
      uPeakHeight: { value: 1.12 },
      uCanyonWidth: { value: 1.0 },
      uRiverAmt: { value: 1.0 },
      uRiverNormal: { value: riverNormalMap },
      uReflMap: { value: rtRefl.texture },
      uReflVP: { value: new Matrix4() },
      uHasRefl: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() {
        vec3 p = position;
        p.z -= 300.0;
        p.y = ${RIVER_Y.toFixed(2)};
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
      uniform sampler2D uRiverNormal;
      uniform sampler2D uReflMap;
      uniform mat4 uReflVP;
      uniform float uHasRefl;
      varying vec3 vWorldPos;
      ${NOISE_GLSL}
      ${MOUNTAIN_HEIGHT_GLSL}

      void main() {
        vec2 wuv = vec2(vWorldPos.x, vWorldPos.z - uTravelZ);
        vec3 V = normalize(cameraPosition - vWorldPos);
        float dist = length(vWorldPos.xz - cameraPosition.xz);

        // Fast analytical underwater riverbed depth (2 vnoise2 taps instead of full mountain evalPeakHeight!)
        float rCenter = sin(wuv.y * 0.015) * 11.5 + cos(wuv.y * 0.032 + 1.2) * 4.2;
        float rDx = abs(wuv.x - rCenter) / max(uCanyonWidth, 0.5);
        float rW = (6.2 + vnoise2(wuv * 0.022) * 7.2) * max(uRiverAmt, 0.65);
        float rMask = 1.0 - smoothstep(rW * 0.72, rW * 1.48, rDx);
        float bedY = -11.8 - smoothstep(0.0, 0.85, rMask) * 2.8;
        if (rMask > 0.25) {
          float islN = vnoise2(vec2((wuv.x - rCenter) * 0.085, wuv.y * 0.026) + vec2(4.7, 9.2));
          float islS = smoothstep(0.54, 0.84, islN);
          bedY += islS * sqrt(islS) * smoothstep(0.28, 0.78, rMask) * 5.8;
        }
        float depth = max(${RIVER_Y.toFixed(2)} - bedY, 0.0);
        float bankCalm = smoothstep(0.0, 0.65, depth);

        // 3-scale hardware-mipmapped flowing river normal map:
        // broad low-frequency current swells persist into the distance so the far river never reads like a flat mirror!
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
        // True physical water Schlick Fresnel (IOR = 1.333 -> F0 = 0.02):
        // transparent at steep angles so submerged banks show through, mirror-reflective at grazing angles!
        float wFres = 0.02 + 0.98 * pow(1.0 - ndvW, 5.0);

        // Exact planar reflection with grazing-angle vertical ripple stretch so distant reflections shimmer like real water
        vec3 envRefl = mix(uSkyHorizon * 0.92, uSkyZenith * 1.25, clamp(R.y * 1.9, 0.0, 1.0));
        if (uHasRefl > 0.5) {
          vec4 rClip = uReflVP * vec4(vWorldPos.x, ${RIVER_Y.toFixed(2)}, vWorldPos.z, 1.0);
          if (rClip.w > 0.001) {
            vec2 rUv = (rClip.xy / rClip.w) * 0.5 + 0.5;
            float graze = 1.0 - ndvW;
            vec2 rDistort = vec2(wN.x * (0.048 + 0.042 * graze), wN.z * (0.055 + 0.11 * graze * graze)) * (0.20 + 0.80 * bankCalm);
            vec2 sUv = clamp(rUv + rDistort, vec2(0.003), vec2(0.997));
            vec3 rTex = texture2D(uReflMap, sUv).rgb;
            float edgeFade = smoothstep(0.0, 0.035, min(min(sUv.x, 1.0 - sUv.x), min(sUv.y, 1.0 - sUv.y)));
            envRefl = mix(envRefl, rTex, edgeFade * 0.98);
          }
        }

        // Snell-refracted optical path length through the water column -> Beer-Lambert scattering opacity
        float sinT2 = (1.0 - ndvW * ndvW) / (1.333 * 1.333);
        float cosT = sqrt(max(1.0 - sinT2, 0.06));
        float pathLen = depth / cosT;
        float volScatter = 1.0 - exp(-pathLen * 0.92);
        float dNorm = clamp(depth / 2.2, 0.0, 1.0);
        // Glacial mineral silt in-scattering (teal-slate in shallows -> deep alpine navy in the channel)
        vec3 bodyWater = mix(vec3(0.025, 0.088, 0.105), vec3(0.006, 0.024, 0.042), smoothstep(0.0, 0.78, dNorm));

        // Sun glitter modulated by drifting cloud shadows
        float shadow = 1.0;
        if (uCloudCover > 0.06) {
          float tC = (190.0 - vWorldPos.y) / max(uSunDir.y, 0.18);
          vec2 cUv = (wuv + uSunDir.xz * min(tC, 650.0)) * 0.0052 + vec2(uTime * 0.016, 0.0);
          float cRaw = smoothstep(0.28, 0.74, fbm2(cUv + vec2(3.1, -1.9)));
          float cSh = smoothstep(1.0 - uCloudCover * 1.08, 1.0 - uCloudCover * 1.08 + 0.34, cRaw);
          shadow *= (1.0 - cSh * 0.76);
        }
        vec3 H = normalize(V + uSunDir);
        float wSpecSharp = pow(max(dot(wN, H), 0.0), 360.0) * 5.2;
        float wSpecBroad = pow(max(dot(wN, H), 0.0), 48.0) * 0.32;

        // Subtle organic broken shoreline foam right where water meets the cobble bank
        float foamFlow = fbm2(wuv * vec2(0.24, 0.09) + vec2(rn1.x * 0.6, uTime * 0.85));
        float foamFine = vnoise2(wuv * vec2(0.95, 0.40) + vec2(0.0, uTime * 2.0));
        float bankFoam = (1.0 - smoothstep(0.0, 0.38, depth)) * smoothstep(0.48, 0.82, foamFlow * 0.65 + foamFine * 0.35);

        // Energy-conserving radiative transfer over the rendered submerged riverbed:
        // bedTrans = (1 - F) * exp(-k * pathLen) shows the submerged valley banks until scattering hides them!
        float bedTrans = (1.0 - wFres) * (1.0 - volScatter) * (1.0 - bankFoam * 0.42);
        float waterAlpha = clamp(1.0 - bedTrans, 0.015, 1.0);
        vec3 col = (bodyWater * (1.0 - wFres) * volScatter + envRefl * wFres) / waterAlpha
                 + uSunCol * (wSpecSharp + wSpecBroad) * (0.28 + 0.72 * shadow);
        col = mix(col, mix(uSkyHorizon * 0.72, vec3(0.95, 0.97, 1.0), 0.62), bankFoam * 0.42);

        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          vec3 pDir = toP / max(pDist, 0.001);
          float pSpec = pow(max(dot(wN, normalize(pDir + V)), 0.0), 64.0);
          float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0011);
          col += uAccent * (0.55 + pSpec * 2.4) * pAtten * uPortalOpen;
        }

        // Fast matching valley mist fade over the river (analytic + single 3D wisp modulation, zero heavy raymarch!)
        vec3 rd = normalize(vWorldPos - cameraPosition);
        float sunFwd = pow(max(dot(rd, uSunDir), 0.0), 4.0);
        float wisp = vnoise3(vec3(vWorldPos.x * 0.018 + uTime * 0.024, -0.4, (vWorldPos.z - uTravelZ) * 0.018));
        float mistFac = clamp((1.0 - exp(-dist * 0.0092 * uValleyMist)) * (0.68 + 0.42 * wisp), 0.0, 0.92);
        vec3 fogShadowCol = mix(uCloudDark * 0.92, uSkyHorizon * 0.66, 0.52);
        vec3 fogLitCol = mix(uSkyHorizon * 0.94, uSunCol * 0.55 + uSkyHorizon * 0.60, 0.35 + 0.55 * sunFwd);
        col = mix(col, mix(fogShadowCol, fogLitCol, 0.55), mistFac);

        // Matching alpine aerial perspective into exact skyMat color at ray direction rd
        // Layered haze: thicker low in the valley, so each range further away stands paler
        float hazeLow = exp(-max(vWorldPos.y + 12.0, 0.0) / 60.0);
        float fog = smoothstep(90.0, 520.0, dist) * mix(0.75, 1.0, hazeLow);
        float skyElev = max(rd.y, 0.0);
        float sunAlign = max(dot(rd, uSunDir), 0.0);
        float horizBand = exp(-abs(rd.y) * 11.0);
        vec3 fogCol = mix(uSkyHorizon, uSkyZenith, pow(clamp(skyElev * 2.0, 0.0, 1.0), 0.56))
                    + mix(uSkyHorizon, uSunCol * 0.45, 0.45 * pow(sunAlign, 2.2)) * horizBand * 0.34
                    + uSunCol * 0.12 * pow(sunAlign, 8.0);
        col = mix(col, fogCol, fog);
        gl_FragColor = vec4(col, waterAlpha);
      }
    `,
  });
  const riverMesh = new Mesh(riverGeo, riverMat);
  riverMesh.renderOrder = 2;
  scene.add(riverMesh);

  // Giant distant ranges: a real heightfield of massive snow peaks far beyond the valley, several times taller than its
  // walls. It keeps its distance (moving with the camera) so it reads as the horizon, and its foot dissolves in haze.
  const rangeGeo = new PlaneGeometry(2200, 420, 260, 70);
  rangeGeo.rotateX(-Math.PI / 2);
  const rangeMat = new ShaderMaterial({
    uniforms: {
      uSunDir: terrMat.uniforms.uSunDir,
      uSunCol: terrMat.uniforms.uSunCol,
      uSkyZenith: terrMat.uniforms.uSkyZenith,
      uSkyHorizon: terrMat.uniforms.uSkyHorizon,
      uCloudDark: terrMat.uniforms.uCloudDark,
      uSnowLine: terrMat.uniforms.uSnowLine,
      uTravelZ: terrMat.uniforms.uTravelZ,
      uValleyMist: terrMat.uniforms.uValleyMist,
      uRangeHeight: { value: 1.0 },
    },
    vertexShader: /* glsl */ `
      uniform float uTravelZ;
      uniform float uRangeHeight;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying float vH;
      varying vec2 vXZ;
      ${NOISE_GLSL}
      float rangeH(vec2 q) {
        float h = 0.0, a = 1.0;
        vec2 p = q * 0.003;
        mat2 r = mat2(0.8, -0.6, 0.6, 0.8);
        float wgt = 1.0;
        for (int i = 0; i < 5; i++) {
          float n = 1.0 - abs(vnoise2(p) * 2.0 - 1.0);
          n = (i == 0 ? n : n * n) * wgt;
          wgt = clamp(n * 1.5, 0.2, 1.0);
          h += n * a;
          a *= 0.42;
          p = r * p * 2.1 + 3.7;
        }
        // Massif in the middle of the band, falling to the haze at its front and back edges
        float band = smoothstep(-210.0, -60.0, q.y) * smoothstep(210.0, 40.0, q.y);
        return h * band * 330.0 * uRangeHeight - 60.0;
      }
      void main() {
        // Slow parallax: the range drifts a little with the flight, far less than the valley
        vec2 q = vec2(position.x + cameraPosition.x * 0.85 + uTravelZ * 0.03, position.z);
        float h = rangeH(q);
        float e = 6.0;
        vec3 n = normalize(vec3(h - rangeH(q + vec2(e, 0.0)), e, h - rangeH(q + vec2(0.0, e))));
        vec3 wp = vec3(position.x + cameraPosition.x, h, cameraPosition.z - 820.0 + position.z);
        vWorldPos = wp;
        vNormal = n;
        vH = h;
        vXZ = q;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSunDir;
      uniform vec3 uSunCol;
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform vec3 uCloudDark;
      uniform float uSnowLine;
      uniform float uValleyMist;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying float vH;
      varying vec2 vXZ;
      ${NOISE_GLSL}
      void main() {
        vec3 N = normalize(vNormal);
        float slope = 1.0 - N.y;
        // Snow holds on the gentler faces high up; steep rock faces stay dark
        float hN = (vH + 60.0) / 330.0;
        float snow = smoothstep(0.2 + uSnowLine * 0.3, 0.35 + uSnowLine * 0.3, hN + (vnoise2(vXZ * 0.03) - 0.5) * 0.15) * smoothstep(0.7, 0.4, slope);
        vec3 albedo = mix(vec3(0.13, 0.13, 0.14), vec3(0.85, 0.88, 0.94), snow);
        float ndl = max(dot(N, uSunDir), 0.0);
        vec3 amb = mix(uCloudDark * 0.9, uSkyZenith * 0.9 + uSkyHorizon * 0.4, N.y * 0.5 + 0.5);
        vec3 col = albedo * (amb + uSunCol * 0.85 * ndl);
        // Aerial perspective: strong at the foot, thinner up the summits, so the base dissolves into the horizon haze
        vec3 rd = normalize(vWorldPos - cameraPosition);
        vec3 fogCol = mix(uSkyHorizon, uSkyZenith, pow(clamp(max(rd.y, 0.0) * 2.0, 0.0, 1.0), 0.56));
        float sunAlign = max(dot(rd, uSunDir), 0.0);
        fogCol += uSunCol * 0.12 * pow(sunAlign, 8.0);
        float haze = mix(0.95, 0.5, smoothstep(-40.0, 220.0, vH));
        col = mix(col, fogCol, haze);
        // The valley mist layer continues all the way out: integrate the ray's length inside it analytically,
        // so the foot of the far range sinks into the same mist as the valley
        float fogTop = -12.0 + 23.5 * uValleyMist;
        float tHit = length(vWorldPos - cameraPosition);
        float inFog = 0.0;
        if (cameraPosition.y < fogTop) inFog = rd.y > 0.001 ? min(tHit, (fogTop - cameraPosition.y) / rd.y) : tHit;
        else if (rd.y < -0.001) inFog = max(tHit - (fogTop - cameraPosition.y) / rd.y, 0.0);
        float mist = 1.0 - exp(-inFog * 0.0042 * uValleyMist);
        float sunFwd = pow(max(dot(rd, uSunDir), 0.0), 4.0);
        vec3 mistCol = mix(mix(uCloudDark * 0.92, uSkyHorizon * 0.66, 0.52), mix(uSkyHorizon * 0.7, uSunCol * 0.4 + uSkyHorizon * 0.45, 0.35 + 0.55 * sunFwd), 0.6);
        col = mix(col, mistCol, mist);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const rangeMesh = new Mesh(rangeGeo, rangeMat);
  rangeMesh.frustumCulled = false;
  rangeMesh.renderOrder = 0.5;
  scene.add(rangeMesh);

  // 3. Delicate Wind-Blown Alpine Spindrift Snow Flakes
  const snow = createStreakField({
    count: 180,
    rMin: 4.0,
    rMax: 30,
    yOffset: 2.0,
    yScale: 0.65,
    baseLength: 2.6,
    baseWidth: 0.08,
    goldRatio: 0.45,
    speedScale: 1.1,
  });
  snow.mesh.renderOrder = 3;
  scene.add(snow.mesh);

  const reflCamera = new PerspectiveCamera(55, 1, 0.1, 1400);
  const reflFwd = new Vector3();
  const reflUp = new Vector3();
  const reflTarget = new Vector3();
  const prevClearCol = new Color();

  return {
    name: "peaks",
    label: "Mountain Peaks",
    scene,
    setFloorMode(mode) {
      terrMat.uniforms.uFloorMode.value = mode;
      riverMesh.visible = mode === 0 && terrMat.uniforms.uRiverAmt.value > 0.05;
    },
    applyVariation({ palette, dist, seed }) {
      const rnd = seed != null;
      const sunDir = dist.sunDir ? new Vector3(...dist.sunDir).normalize() : new Vector3(0.48, 0.17, -0.86).normalize();
      if (rnd) {
        if (Math.random() < 0.5) sunDir.x = -sunDir.x;
        sunDir.x += (Math.random() - 0.5) * 0.30;
        sunDir.y = Math.max(0.08, Math.min(0.45, sunDir.y + (Math.random() - 0.5) * 0.12));
        sunDir.normalize();
      }
      const sunCol = dist.sunCol ? new Color(...dist.sunCol) : palette.accent.clone().multiplyScalar(1.3);
      const skyZenith = dist.skyZenith ? new Color(...dist.skyZenith) : palette.bg.clone();
      const skyHorizon = dist.skyHorizon ? new Color(...dist.skyHorizon) : palette.primary.clone();
      const cloudDark = dist.cloudDark ? new Color(...dist.cloudDark) : palette.bg.clone().multiplyScalar(1.4);

      skyMat.uniforms.uAccent.value.copy(palette.accent);
      skyMat.uniforms.uSunDir.value.copy(sunDir);
      skyMat.uniforms.uSunCol.value.copy(sunCol);
      skyMat.uniforms.uSkyZenith.value.copy(skyZenith);
      skyMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      skyMat.uniforms.uCloudDark.value.copy(cloudDark);
      const cloudCover = Math.max(0.14, Math.min(0.84, (dist.cloudCover ?? 0.46) + (rnd ? (Math.random() - 0.5) * 0.36 : 0.0)));
      skyMat.uniforms.uCloudCover.value = cloudCover;
      skyMat.uniforms.uStarVis.value = dist.starVis ?? 0.0;

      const peakHeight = (dist.peakHeight ?? 1.12) * (rnd ? 0.74 + Math.random() * 0.56 : 1.0);
      const canyonWidth = (dist.canyonWidth ?? 1.0) * (rnd ? 0.78 + Math.random() * 0.48 : 1.0);
      // 4 valley floor archetypes: 0 = River, 1 = Dry Riverbed, 2 = Winding Path, 3 = Sunken Holloway
      const floorMode = rnd ? Math.floor(Math.random() * 4) : (dist.floorMode ?? 0);
      const riverAmt = (floorMode === 0 || floorMode === 2) ? (rnd ? 0.65 + Math.random() * 0.80 : (dist.riverAmt ?? 1.0)) : 1.0;

      terrMat.uniforms.uAccent.value.copy(palette.accent);
      terrMat.uniforms.uSunDir.value.copy(sunDir);
      terrMat.uniforms.uSunCol.value.copy(sunCol);
      terrMat.uniforms.uSkyZenith.value.copy(skyZenith);
      terrMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      terrMat.uniforms.uCloudDark.value.copy(cloudDark);
      terrMat.uniforms.uCloudCover.value = cloudCover;
      terrMat.uniforms.uPeakHeight.value = peakHeight;
      terrMat.uniforms.uGrassCol.value.setRGB(...(dist.grassCol ?? [0.2, 0.18, 0.12]));
      rangeMat.uniforms.uRangeHeight.value = rnd ? 0.75 + Math.random() * 0.6 : 1.0;
      terrMat.uniforms.uCanyonWidth.value = canyonWidth;
      terrMat.uniforms.uRiverAmt.value = riverAmt;
      terrMat.uniforms.uFloorMode.value = floorMode;
      terrMat.uniforms.uSnowLine.value = Math.max(0.16, Math.min(0.72, (dist.snowLine ?? 0.42) + (rnd ? (Math.random() - 0.5) * 0.30 : 0.0)));
      const valleyMist = Math.max(0.25, Math.min(1.50, (dist.valleyMist ?? 1.05) * (rnd ? 0.55 + Math.random() * 0.85 : 1.0)));
      terrMat.uniforms.uValleyMist.value = valleyMist;
      terrMat.uniforms.uTreeAmt.value = Math.max(0.10, Math.min(1.35, (dist.treeAmt ?? 0.85) * (rnd ? 0.55 + Math.random() * 0.85 : 1.0)));

      riverMesh.visible = floorMode === 0 && riverAmt > 0.05;
      riverMat.uniforms.uAccent.value.copy(palette.accent);
      riverMat.uniforms.uSunDir.value.copy(sunDir);
      riverMat.uniforms.uSunCol.value.copy(sunCol);
      riverMat.uniforms.uSkyZenith.value.copy(skyZenith);
      riverMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      riverMat.uniforms.uCloudDark.value.copy(cloudDark);
      riverMat.uniforms.uCloudCover.value = cloudCover;
      riverMat.uniforms.uValleyMist.value = valleyMist;
      riverMat.uniforms.uPeakHeight.value = peakHeight;
      riverMat.uniforms.uCanyonWidth.value = canyonWidth;
      riverMat.uniforms.uRiverAmt.value = riverAmt;

      snow.material.uniforms.uWarmColor.value.copy(sunCol).multiplyScalar(0.55);
      snow.material.uniforms.uCoolColor.value.copy(skyHorizon).multiplyScalar(0.85);
    },
    update(ctx) {
      sky.position.copy(ctx.camPos);
      skyMat.uniforms.uTime.value = ctx.time;
      skyMat.uniforms.uTravelZ.value = ctx.travelZ;
      skyMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      skyMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      terrMat.uniforms.uTime.value = ctx.time;
      terrMat.uniforms.uTravelZ.value = ctx.travelZ;
      terrMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      terrMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      riverMat.uniforms.uTime.value = ctx.time;
      riverMat.uniforms.uTravelZ.value = ctx.travelZ;
      riverMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      riverMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      snow.material.uniforms.uTime.value = ctx.time;
      snow.material.uniforms.uTravelZ.value = ctx.travelZ;
      snow.material.uniforms.uBoost.value = ctx.boost;
      snow.material.uniforms.uPortalPos.value.copy(ctx.portalPos);
      snow.material.uniforms.uPortalOpen.value = ctx.portalOpen;

      // Render planar mountain + sky reflection mirrored across exact flat water plane y = RIVER_Y
      // Skip during portal preview (ctx.isPreview) so dual-scene frames never render nested reflection passes
      if (riverMesh.visible && !ctx.isPreview && ctx.renderer && ctx.camera) {
        const renderer = ctx.renderer;
        const cam = ctx.camera;
        const rw = Math.max(180, Math.round(renderer.domElement.width * 0.30));
        const rh = Math.max(112, Math.round(renderer.domElement.height * 0.30));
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

        sky.position.copy(reflCamera.position);
        const snowVis = snow.mesh.visible;
        snow.mesh.visible = false;
        riverMesh.visible = false;
        terrMat.side = DoubleSide;
        nearMat.side = DoubleSide;
        terrMat.uniforms.uClipBelow.value = 1.0;
        if (ctx.portalSystem) {
          ctx.portalSystem.setReflPass(true, null, rw, rh, RIVER_Y - 0.35);
        }

        renderer.setRenderTarget(rtRefl);
        renderer.setClearColor(0x000000, 1);
        renderer.clear(true, true, false);
        renderer.render(scene, reflCamera);

        renderer.setRenderTarget(prevTarget);
        renderer.setClearColor(prevClearCol, prevClearAlpha);
        sky.position.copy(ctx.camPos);
        snow.mesh.visible = snowVis;
        riverMesh.visible = true;
        terrMat.side = 0;
        nearMat.side = 0;
        terrMat.uniforms.uClipBelow.value = 0.0;
        if (ctx.portalSystem) ctx.portalSystem.setReflPass(false);
        riverMat.uniforms.uHasRefl.value = 1.0;
      } else {
        riverMat.uniforms.uHasRefl.value = 0.0;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// WORLD 7: DESERT DUNES & MONOLITHS (Photorealistic Barchan Erg, Ripple Normal Maps & Half-Buried Megaliths)
// ---------------------------------------------------------------------------
function createDesertDunesWorld(NOISE_GLSL, createStreakField) {
  const scene = new Scene();

  // Procedural seamless 256x256 wind-rippled aeolian sand normal & quartz-sparkle detail map (hardware mipmapped!)
  function createSandRippleMaps(size = 256) {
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
        // Organic bifurcating aeolian sand ripples + fine quartz grain
        const warp = (tnoise(u, v, 4, 2.1) - 0.5) * 0.42 + (tnoise(u, v, 8, 5.7) - 0.5) * 0.16;
        const phase = (u * 14.0 + warp * 5.2) * Math.PI * 2;
        // Asymmetric wind-ripple profile (steeper leeward face, gentler windward back)
        const rip = Math.sin(phase) + 0.24 * Math.sin(phase * 2.0 - 0.6);
        const grain = tnoise(u, v, 48, 11.3) * 0.5 + tnoise(u, v, 96, 19.7) * 0.5;
        hBuf[y * size + x] = rip * 0.36 + (grain - 0.5) * 0.18;
      }
    }
    const normData = new Uint8Array(size * size * 4);
    const detData = new Uint8Array(size * size * 4);
    const str = 3.8;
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

        // Detail map: R = ripple height, G = random quartz glint facet, B = fine sand grain
        const spark = phash(x, y, size, 31.7);
        const grain = tnoise(x / size, y / size, 64, 17.1);
        detData[i4]     = Math.round(Math.max(0, Math.min(1, hBuf[y * size + x] * 0.6 + 0.5)) * 255);
        detData[i4 + 1] = Math.round(spark * 255);
        detData[i4 + 2] = Math.round(grain * 255);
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
  const sandMaps = createSandRippleMaps(256);

  // 1. Desert Sky with Scorching Sun Aureole, High-Altitude Dust Cirrus & Starry Night Mode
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
      uSunDir: { value: new Vector3(0.62, 0.16, -0.77).normalize() },
      uSunCol: { value: new Color(2.75, 1.55, 0.72) },
      uSkyZenith: { value: new Color(0.06, 0.13, 0.28) },
      uSkyHorizon: { value: new Color(0.82, 0.52, 0.28) },
      uDustAmt: { value: 0.95 },
      uStarVis: { value: 0.0 },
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
      uniform float uDustAmt;
      uniform float uStarVis;
      varying vec3 vDir;
      ${NOISE_GLSL}

      void main() {
        vec3 d = normalize(vDir);
        float elev = max(d.y, 0.0);
        vec3 col = mix(uSkyHorizon, uSkyZenith, pow(clamp(elev * 1.85, 0.0, 1.0), 0.54));

        // Thick desert dust horizon belt + blazing solar/lunar Mie scattering halo
        float sunAlign = max(dot(d, uSunDir), 0.0);
        float dustBelt = exp(-abs(d.y) * mix(9.0, 4.5, clamp(uDustAmt * 0.6, 0.0, 1.0)));
        col += mix(uSkyHorizon * 0.45, uSunCol * 0.48, 0.35 + 0.55 * pow(sunAlign, 2.0)) * dustBelt * (0.36 + 0.24 * uDustAmt);
        col += uSunCol * (0.16 * pow(sunAlign, 6.0) + 0.58 * pow(sunAlign, 48.0));
        col += uSunCol * smoothstep(0.9982, 0.9994, sunAlign) * (4.2 - uDustAmt * 1.2);

        // Wind-combed high-altitude desert cirrus / dust veils
        if (d.y > 0.01) {
          vec2 cUv = (d.xz / (d.y + 0.18)) * 0.65 + vec2(uTime * 0.012, -uTravelZ * 0.0005);
          float w1 = fbm2(cUv * vec2(1.6, 0.45));
          float w2 = fbm2(cUv * vec2(3.2, 1.1) + vec2(w1 * 1.3, -w1 * 0.7));
          float veil = smoothstep(0.50, 0.88, w1 * 0.55 + w2 * 0.45) * smoothstep(0.01, 0.24, d.y);
          vec3 veilCol = mix(uSkyHorizon * 0.95, uSunCol * 0.72, 0.35 + 0.50 * pow(sunAlign, 3.0));
          col = mix(col, veilCol, clamp(veil * 0.42, 0.0, 0.50));
        }

        if (uStarVis > 0.01 && d.y > 0.02) {
          float st = starLayer(d, 165.0, 0.930, uTime);
          col += mix(vec3(0.84, 0.92, 1.0), vec3(1.0, 0.92, 0.78), hash13(floor(d * 165.0))) * st * 3.0 * smoothstep(0.02, 0.22, d.y) * uStarVis;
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

  // 2. Smooth Sculptural Barchan Sand Dunes (shared heightfield -> zero triangle faceting, zero flat height clamp!)
  const DUNE_HEIGHT_GLSL = /* glsl */ `
    float evalDuneHeight(vec2 wuv, float zLocal, float duneAmp, float duneFreq) {
      vec2 w = wuv * 0.0165 * duneFreq;
      float warp1 = fbm2(w * 0.65 + vec2(2.3, -1.7)) * 2.4;
      float warp2 = fbm2(w * 1.35 + vec2(-3.1, 4.2)) * 0.9;
      // Sweeping S-curved barchan dune ridges (smoothly sharpened knife crests without jagged artifacts)
      float s1 = sin(w.x * 1.15 + w.y * 0.68 + warp1);
      float s2 = sin(w.x * 0.62 - w.y * 1.32 + warp1 * 0.65 + warp2);
      float d1 = 1.0 - sqrt(s1 * s1 + 0.025);
      float d2 = 1.0 - sqrt(s2 * s2 + 0.035);
      float macro = fbm2(w * 0.32) * 5.2;
      // Keep central flight corridor slightly gentler so camera skims thrillingly over undulating dunes
      float flankBoost = 0.62 + 0.72 * smoothstep(14.0, 75.0, abs(wuv.x));
      float h = (pow(max(d1, 0.0), 1.45) * 8.2 + pow(max(d2, 0.0), 1.65) * 4.4 + macro) * duneAmp * flankBoost;
      // Full constant dune height at all distances (emerge cleanly from horizon haze without rising)
      return -12.6 + h;
    }
  `;

  const obCount = 26;
  const obUniforms = [];
  const obPos = new Float32Array(obCount * 4); // x, baseY, z, tiltZ
  const obDim = new Float32Array(obCount * 4); // w, h, d, seed
  const dummy = new Object3D();
  for (let i = 0; i < obCount; i++) {
    const side = i % 2 === 0 ? 1 : -1;
    const ox = side * (22.0 + Math.pow(Math.random(), 0.82) * 92.0);
    const oz = -520 + (i / obCount) * 545 + (Math.random() - 0.5) * 16.0;
    const tilt = (Math.random() - 0.5) * 0.24;
    const ow = 5.2 + Math.random() * 6.8;
    const oh = 34.0 + Math.random() * 48.0;
    const od = 4.5 + Math.random() * 5.8;
    obPos[i * 4] = ox;
    obPos[i * 4 + 1] = -20.0;
    obPos[i * 4 + 2] = oz;
    obPos[i * 4 + 3] = tilt;

    obDim[i * 4] = ow;
    obDim[i * 4 + 1] = oh;
    obDim[i * 4 + 2] = od;
    obDim[i * 4 + 3] = Math.random() * 100.0;

    // Pack (x, z, avgRadius, height) for analytic sun-cast shadow raytracing on the sand dunes
    obUniforms.push(new Vector4(ox, oz, (ow + od) * 0.27, oh));
  }

  const duneGeo = new PlaneGeometry(980, 660, 240, 190);
  duneGeo.rotateX(-Math.PI / 2);
  const duneMat = new ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSunDir: { value: new Vector3(0.62, 0.16, -0.77).normalize() },
      uSunCol: { value: new Color(2.75, 1.55, 0.72) },
      uSkyZenith: { value: new Color(0.06, 0.13, 0.28) },
      uSkyHorizon: { value: new Color(0.82, 0.52, 0.28) },
      uSandLit: { value: new Color(0.84, 0.58, 0.34) },
      uSandShadow: { value: new Color(0.16, 0.10, 0.12) },
      uDuneAmp: { value: 1.05 },
      uDuneFreq: { value: 1.0 },
      uDustAmt: { value: 0.95 },
      uSandNormal: { value: sandMaps.normalMap },
      uSandDetail: { value: sandMaps.detailMap },
      uObs: { value: obUniforms },
    },
    vertexShader: /* glsl */ `
      uniform float uTravelZ;
      uniform float uDuneAmp;
      uniform float uDuneFreq;
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying float vZLocal;
      ${NOISE_GLSL}
      ${DUNE_HEIGHT_GLSL}

      void main() {
        const float cellZ = 660.0 / 190.0;
        float zFrac = mod(uTravelZ, cellZ);
        vec3 p = position;
        p.z += zFrac - 300.0;
        vec2 wuv = vec2(p.x, p.z - uTravelZ);

        p.y = evalDuneHeight(wuv, p.z, uDuneAmp, uDuneFreq);
        vWuv = wuv;
        vZLocal = p.z;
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
      uniform vec3 uSandLit;
      uniform vec3 uSandShadow;
      uniform float uDuneAmp;
      uniform float uDuneFreq;
      uniform float uDustAmt;
      uniform sampler2D uSandNormal;
      uniform sampler2D uSandDetail;
      uniform vec4 uObs[26];
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying float vZLocal;
      ${NOISE_GLSL}
      ${DUNE_HEIGHT_GLSL}

      // Low-altitude blowing desert sand/dust haze density skimming across dune crests
      float sampleSandHaze(vec3 p, float t, float travelZ, float dustAmt) {
        float topY = -6.0 + 14.0 * dustAmt;
        if (p.y > topY) return 0.0;
        float hFrac = clamp((p.y + 13.0) / max(topY + 13.0, 1.0), 0.0, 1.0);
        vec3 fp = vec3(p.x * 0.015 + t * 0.09, p.y * 0.09, (p.z - travelZ) * 0.015);
        float w1 = fbm3(fp);
        float w2 = fbm3(fp * 2.2 + vec3(w1 * 1.1, 0.0, -w1 * 0.8));
        float streaks = smoothstep(0.26, 0.82, w1 * 0.62 + w2 * 0.38);
        return streaks * pow(1.0 - hFrac, 1.65) * dustAmt;
      }

      void main() {
        vec3 V = normalize(cameraPosition - vWorldPos);
        float dist = length(vWorldPos.xz - cameraPosition.xz);

        // Smooth exact barchan dune normal via heightfield finite differences (ZERO flat polygon faceting!)
        float eps = 0.55 + dist * 0.0018;
        float hC = evalDuneHeight(vWuv, vZLocal, uDuneAmp, uDuneFreq);
        float hX = evalDuneHeight(vWuv + vec2(eps, 0.0), vZLocal, uDuneAmp, uDuneFreq);
        float hZ = evalDuneHeight(vWuv + vec2(0.0, eps), vZLocal, uDuneAmp, uDuneFreq);
        vec3 baseN = normalize(vec3(hC - hX, eps, hC - hZ));

        // Hardware-mipmapped aeolian wind-rippled sand normal & sparkle detail maps (two scales)
        vec2 ripUv1 = vWuv * 0.095 + vec2(fbm2(vWuv * 0.025) * 0.8);
        vec2 ripUv2 = vWuv * 0.24 - vec2(fbm2(vWuv * 0.04) * 0.5);
        vec3 rn1 = texture2D(uSandNormal, ripUv1).xyz * 2.0 - 1.0;
        vec3 rn2 = texture2D(uSandNormal, ripUv2).xyz * 2.0 - 1.0;
        vec4 det = texture2D(uSandDetail, ripUv2);
        // Windward slopes carry crisp ripples; steeper leeward avalanche slip-faces stay velvety smooth
        float rippleMask = smoothstep(0.45, 0.85, baseN.y) * (1.0 - smoothstep(110.0, 290.0, dist));
        vec3 N = normalize(baseN + vec3(rn1.x * 0.16 + rn2.x * 0.08, 0.0, rn1.y * 0.16 + rn2.y * 0.08) * rippleMask);

        // Macro dune self-shadowing + analytic sun-cast monolith shadows draping over the dunes!
        float hSun = evalDuneHeight(vWuv + uSunDir.xz * 24.0, vZLocal, uDuneAmp, uDuneFreq);
        float shadow = smoothstep(-1.4, 2.8, (hC + uSunDir.y * 24.0) - hSun);

        float obBaseAO = 1.0;
        if (dist < 420.0) {
          vec2 sunXZ = uSunDir.xz;
          float sunXZ2 = max(dot(sunXZ, sunXZ), 0.0001);
          float obShadow = 1.0;
          for (int i = 0; i < 26; i++) {
            vec4 ob = uObs[i];
            float mz = mod(ob.y + uTravelZ + 520.0, 545.0) - 520.0;
            float tLine = clamp(-mz / max(-uPortalPos.z, 40.0), 0.0, 1.0);
            float corridorX = mix(cameraPosition.x, uPortalPos.x, tLine);
            float mx = ob.x;
            float minX = 20.0 + ob.z * 3.3;
            if (abs(mx - corridorX) < minX) mx = corridorX + (mx >= corridorX ? 1.0 : -1.0) * minX;

            vec2 toM = vec2(mx - vWorldPos.x, mz - vWorldPos.z);
            float dBase2 = dot(toM, toM);
            float aoRad = ob.z * 2.4;
            if (dBase2 < aoRad * aoRad) {
              obBaseAO = min(obBaseAO, 0.52 + 0.48 * smoothstep(ob.z * 0.7, aoRad, sqrt(dBase2)));
            }
            float t = dot(toM, sunXZ) / sunXZ2;
            if (t > -ob.z && t < 260.0) {
              float dPerp = length(toM - sunXZ * max(t, 0.0));
              float yRay = vWorldPos.y + uSunDir.y * max(t, 0.0);
              float hNorm = (yRay + 20.0) / max(ob.w, 1.0);
              float halfW = ob.z * (1.0 - clamp(hNorm, 0.0, 1.0) * 0.34);
              float penumbra = 0.45 + max(t, 0.0) * 0.028;
              if (dPerp < halfW + penumbra && hNorm < 1.06 && hNorm > -0.05) {
                float inW = 1.0 - smoothstep(halfW - penumbra * 0.45, halfW + penumbra, dPerp);
                float inH = smoothstep(1.05, 0.92, hNorm);
                float farFade = smoothstep(-518.0, -420.0, mz);
                obShadow = min(obShadow, 1.0 - inW * inH * farFade * 0.90);
              }
            }
          }
          shadow *= obShadow;
        }
        float ndl = max(dot(N, uSunDir), 0.0);
        float lit = ndl * (0.12 + 0.88 * shadow);

        // Velvet desert sand shading: warm ochre/amber sunlit slopes vs dramatic deep violet-umber shadowed slip-faces
        float toneVar = fbm2(vWuv * 0.018) * 0.18 + (det.b - 0.5) * 0.10;
        vec3 sandBase = uSandLit * (0.90 + toneVar);
        vec3 amb = mix(uSandShadow * 0.72, uSkyHorizon * 0.34 + uSkyZenith * 0.32, clamp(N.y * 0.5 + 0.5, 0.0, 1.0));
        vec3 col = mix(sandBase * amb * 1.05, sandBase * (amb + uSunCol * 0.94), smoothstep(0.03, 0.56, lit));
        col *= obBaseAO;

        // Broad sunlit velvet rim-sheen + crisp sparkling quartz sand micro-glints
        vec3 H = normalize(uSunDir + V);
        float velvet = pow(1.0 - max(dot(N, V), 0.0), 2.8) * (0.20 + 0.80 * shadow);
        float sheen = pow(max(dot(N, H), 0.0), 20.0) * 0.22 * (0.18 + 0.82 * shadow);
        float sparkle = pow(max(dot(N, H), 0.0), 92.0) * smoothstep(0.62, 0.96, det.g) * 2.25 * (1.0 - smoothstep(35.0, 155.0, dist)) * shadow;
        col += uSunCol * (sheen + sparkle) + mix(uSkyHorizon, uSunCol * 0.5, 0.45) * velvet * 0.24;

        // Portal bounce light on dunes
        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          float pLit = max(dot(N, toP / max(pDist, 0.001)), 0.0);
          float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0011);
          col += sandBase * uAccent * 3.0 * pLit * pAtten * uPortalOpen;
        }

        // True 12-step raymarched low-altitude blowing sand haze integrated strictly up to terrain hit
        vec3 rd = normalize(vWorldPos - cameraPosition);
        float tHit = length(vWorldPos - cameraPosition);
        float hazeTop = -6.0 + 14.0 * uDustAmt;
        float tMaxH = min(tHit, 440.0);
        float tMinH = 6.0;
        if (rd.y < -0.001 && cameraPosition.y > hazeTop) tMinH = max(tMinH, (hazeTop - cameraPosition.y) / rd.y);
        else if (rd.y > 0.001 && cameraPosition.y < hazeTop) tMaxH = min(tMaxH, (hazeTop - cameraPosition.y) / rd.y);
        if (tMaxH > tMinH + 1.0 && (cameraPosition.y < hazeTop || vWorldPos.y < hazeTop)) {
          float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          const int H_STEPS = 12;
          float hdt = (tMaxH - tMinH) / float(H_STEPS);
          float sunFwd = pow(max(dot(rd, uSunDir), 0.0), 4.0);
          vec3 hazeCol = mix(uSkyHorizon * 0.88, uSunCol * 0.62 + uSkyHorizon * 0.52, 0.25 + 0.65 * sunFwd);
          vec3 hAccum = vec3(0.0);
          float hTrans = 1.0;
          for (int i = 0; i < H_STEPS; i++) {
            if (hTrans < 0.08) break;
            float ht = tMinH + (float(i) + ign) * hdt;
            vec3 hp = cameraPosition + rd * ht;
            float hd = sampleSandHaze(hp, uTime, uTravelZ, uDustAmt);
            if (hd > 0.005) {
              float stepA = 1.0 - exp(-hd * 0.011 * hdt);
              hAccum += hTrans * stepA * hazeCol;
              hTrans *= (1.0 - stepA);
            }
          }
          col = col * hTrans + hAccum;
        }

        // Warm desert atmospheric perspective into the sunlit horizon (reaches 1.0 before far mesh edge)
        float fog = smoothstep(145.0, 515.0, dist);
        vec3 fogCol = mix(uSkyHorizon, uSunCol * 0.42 + uSkyHorizon * 0.65, pow(max(dot(-V, uSunDir), 0.0), 4.0) * 0.45);
        col = mix(col, fogCol, fog);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const duneMesh = new Mesh(duneGeo, duneMat);
  duneMesh.renderOrder = 1;
  scene.add(duneMesh);

  // 3. 26 Colossal Half-Buried Weathered Desert Monoliths & Eroded Temple Pylons (replaces 90 skinny sticks!)
  const obGeo = new BoxGeometry(1, 1, 1, 2, 10, 2);
  obGeo.translate(0, 0.5, 0);
  {
    // Sculpt tapered temple-pylon profile with recessed lintel step & chamfered crown
    const pos = obGeo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      let x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      let taper = 1.0 - y * 0.34;
      if (y > 0.82) taper *= 0.84; // stepped brutalist temple crown
      if (y > 0.95) taper *= 0.68; // chamfered cap
      pos.setXYZ(i, x * taper, y, z * taper);
    }
    obGeo.computeVertexNormals();
  }
  const obMesh = new InstancedMesh(obGeo, null, obCount);
  obMesh.frustumCulled = false;
  obMesh.renderOrder = 2;
  for (let i = 0; i < obCount; i++) {
    dummy.position.set(0, 0, 0);
    dummy.updateMatrix();
    obMesh.setMatrixAt(i, dummy.matrix);
  }
  obGeo.setAttribute("aObPos", new InstancedBufferAttribute(obPos, 4));
  obGeo.setAttribute("aObDim", new InstancedBufferAttribute(obDim, 4));

  const obMat = new ShaderMaterial({
    transparent: true,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSunDir: { value: new Vector3(0.62, 0.16, -0.77).normalize() },
      uSunCol: { value: new Color(2.75, 1.55, 0.72) },
      uSkyZenith: { value: new Color(0.06, 0.13, 0.28) },
      uSkyHorizon: { value: new Color(0.82, 0.52, 0.28) },
      uSandLit: { value: new Color(0.84, 0.58, 0.34) },
      uSandShadow: { value: new Color(0.16, 0.10, 0.12) },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aObPos;
      attribute vec4 aObDim;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vNormal;
      varying float vH;
      varying float vSeed;

      void main() {
        float z = mod(aObPos.z + uTravelZ + 520.0, 545.0) - 520.0;
        float x = aObPos.x;

        float tLine = clamp(-z / max(-uPortalPos.z, 40.0), 0.0, 1.0);
        float corridorX = mix(cameraPosition.x, uPortalPos.x, tLine);
        float minX = 20.0 + aObDim.x * 0.9;
        if (abs(x - corridorX) < minX) x = corridorX + (x >= corridorX ? 1.0 : -1.0) * minX;

        vec3 lp = vec3(position.x * aObDim.x, position.y * aObDim.y, position.z * aObDim.z);
        float tilt = aObPos.w;
        float ct = cos(tilt), st = sin(tilt);
        mat2 rz = mat2(ct, -st, st, ct);
        vec3 rotP = lp;
        rotP.xy = rz * rotP.xy;
        vec3 n = normal;
        n.xy = rz * n.xy;

        vec3 worldPos = vec3(x, aObPos.y, z) + rotP;
        vWorldPos = worldPos;
        vObjPos = lp;
        vNormal = normalize(n);
        vH = position.y;
        vSeed = aObDim.w;
        gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uSunDir;
      uniform vec3 uSunCol;
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform vec3 uSandLit;
      uniform vec3 uSandShadow;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vNormal;
      varying float vH;
      varying float vSeed;
      ${NOISE_GLSL}

      void main() {
        vec3 baseN = normalize(vNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 tp = vObjPos * 0.22 + vec3(vSeed * 1.7);

        // Object-locked weathered sandstone / desert basalt carving + wind-scoured erosion
        float n1 = fbm3(tp);
        float n2 = fbm3(tp * 2.8);
        float blockCourse = smoothstep(0.055, 0.012, abs(fract(vObjPos.y * 0.24) - 0.5));
        float eps = 0.12;
        vec3 g = vec3(
          fbm3(tp + vec3(eps, 0.0, 0.0)) - n1,
          fbm3(tp + vec3(0.0, eps, 0.0)) - n1,
          fbm3(tp + vec3(0.0, 0.0, eps)) - n1
        ) / eps;
        vec3 N = normalize(baseN - (g - baseN * dot(g, baseN)) * 0.30);

        // Ancient weathered sandstone & sun-baked basalt stone albedo
        vec3 darkStone = mix(vec3(0.11, 0.095, 0.09), uSandShadow * 0.95, 0.45);
        vec3 warmStone = mix(vec3(0.32, 0.24, 0.18), uSandLit * 0.55, 0.50);
        vec3 stone = mix(darkStone, warmStone, smoothstep(0.24, 0.78, n1 * 0.65 + n2 * 0.35));
        stone *= (1.0 - blockCourse * 0.36);

        // Wind-blown sand accumulation drifting up the lower buried base of each monolith + soft base contact AO!
        float sandDrift = (1.0 - smoothstep(-13.5, 0.5 + n1 * 5.2, vWorldPos.y));
        stone = mix(stone, uSandLit * 0.78, sandDrift * 0.82);
        float baseAO = 0.68 + 0.32 * smoothstep(-12.5, -5.0, vWorldPos.y);

        // Direct desert sunlight + warm sand-bounce GI from below + cool sky ambient from above
        float ndl = max(dot(N, uSunDir), 0.0);
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.4);
        vec3 skyAmb = mix(uSandLit * 0.42 + uSandShadow * 0.35, uSkyHorizon * 0.48 + uSkyZenith * 0.42, clamp(N.y * 0.5 + 0.5, 0.0, 1.0));
        vec3 col = stone * (skyAmb + uSunCol * 0.86 * ndl) * baseAO;
        col += mix(uSkyHorizon, uSunCol * 0.45, 0.4) * fresnel * 0.22;

        // Local point-light illumination on desert monoliths facing the portal
        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          vec3 pDir = toP / max(pDist, 0.001);
          float pLit = max(dot(N, pDir), 0.0);
          float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0011);
          col += stone * 3.0 * pLit * uAccent * pAtten * uPortalOpen;
        }

        // Subtle recessed ancient carved gold/amber relief band on ~25% of monoliths
        if (fract(vSeed * 0.37) > 0.75) {
          float band = smoothstep(0.016, 0.004, abs(vH - 0.72)) * smoothstep(0.35, 0.72, n2);
          col += mix(uSunCol, uAccent, 0.5) * band * 0.85;
        }

        float dist = length(vWorldPos.xz - cameraPosition.xz);
        // Smoothly fade in from the distant desert haze at full constant height (no rising/scaling pop-in!)
        float fog = smoothstep(130.0, 485.0, dist);
        vec3 fogCol = mix(uSkyHorizon, uSunCol * 0.42 + uSkyHorizon * 0.65, pow(max(dot(-V, uSunDir), 0.0), 4.0) * 0.45);
        float farAlpha = smoothstep(-518.0, -420.0, vWorldPos.z);
        if (farAlpha < 0.005) discard;
        gl_FragColor = vec4(mix(col, fogCol, fog), farAlpha);
      }
    `,
  });
  obMesh.material = obMat;
  scene.add(obMesh);

  // 4. Fine Blowing Sand & Golden Dust Motes skimming low over the dunes
  const dust = createStreakField({
    count: 170,
    rMin: 3.5,
    rMax: 28,
    yOffset: -1.8,
    yScale: 0.32,
    baseLength: 2.8,
    baseWidth: 0.075,
    goldRatio: 0.85,
    speedScale: 1.2,
  });
  dust.mesh.renderOrder = 3;
  scene.add(dust.mesh);

  return {
    name: "dunes",
    label: "Desert Dunes",
    scene,
    applyVariation({ palette, dist, seed }) {
      const rnd = seed != null;
      const sunDir = dist.sunDir ? new Vector3(...dist.sunDir).normalize() : new Vector3(0.62, 0.16, -0.77).normalize();
      if (rnd) {
        if (Math.random() < 0.5) sunDir.x = -sunDir.x;
        sunDir.x += (Math.random() - 0.5) * 0.26;
        sunDir.y = Math.max(0.08, Math.min(0.38, sunDir.y + (Math.random() - 0.5) * 0.10));
        sunDir.normalize();
      }
      const sunCol = dist.sunCol ? new Color(...dist.sunCol) : palette.accent.clone().multiplyScalar(1.3);
      const skyZenith = dist.skyZenith ? new Color(...dist.skyZenith) : palette.bg.clone();
      const skyHorizon = dist.skyHorizon ? new Color(...dist.skyHorizon) : palette.primary.clone();
      const sandLit = dist.sandLit ? new Color(...dist.sandLit) : new Color(0.84, 0.58, 0.34);
      const sandShadow = dist.sandShadow ? new Color(...dist.sandShadow) : new Color(0.16, 0.10, 0.12);
      const dustAmt = Math.max(0.32, Math.min(1.60, (dist.dustAmt ?? 0.95) * (rnd ? 0.62 + Math.random() * 0.78 : 1.0)));

      skyMat.uniforms.uAccent.value.copy(palette.accent);
      skyMat.uniforms.uSunDir.value.copy(sunDir);
      skyMat.uniforms.uSunCol.value.copy(sunCol);
      skyMat.uniforms.uSkyZenith.value.copy(skyZenith);
      skyMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      skyMat.uniforms.uDustAmt.value = dustAmt;
      skyMat.uniforms.uStarVis.value = dist.starVis ?? 0.0;

      duneMat.uniforms.uAccent.value.copy(palette.accent);
      duneMat.uniforms.uSunDir.value.copy(sunDir);
      duneMat.uniforms.uSunCol.value.copy(sunCol);
      duneMat.uniforms.uSkyZenith.value.copy(skyZenith);
      duneMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      duneMat.uniforms.uSandLit.value.copy(sandLit);
      duneMat.uniforms.uSandShadow.value.copy(sandShadow);
      duneMat.uniforms.uDuneAmp.value = (dist.duneAmp ?? 1.05) * (rnd ? 0.74 + Math.random() * 0.56 : 1.0);
      duneMat.uniforms.uDuneFreq.value = (dist.duneFreq ?? 1.0) * (rnd ? 0.76 + Math.random() * 0.52 : 1.0);
      duneMat.uniforms.uDustAmt.value = dustAmt;

      obMat.uniforms.uAccent.value.copy(palette.accent);
      obMat.uniforms.uSunDir.value.copy(sunDir);
      obMat.uniforms.uSunCol.value.copy(sunCol);
      obMat.uniforms.uSkyZenith.value.copy(skyZenith);
      obMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      obMat.uniforms.uSandLit.value.copy(sandLit);
      obMat.uniforms.uSandShadow.value.copy(sandShadow);

      dust.material.uniforms.uWarmColor.value.copy(sunCol).multiplyScalar(0.55);
      dust.material.uniforms.uCoolColor.value.copy(skyHorizon).multiplyScalar(0.85);
    },
    update(ctx) {
      sky.position.copy(ctx.camPos);
      skyMat.uniforms.uTime.value = ctx.time;
      skyMat.uniforms.uTravelZ.value = ctx.travelZ;
      skyMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      skyMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      duneMat.uniforms.uTime.value = ctx.time;
      duneMat.uniforms.uTravelZ.value = ctx.travelZ;
      duneMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      duneMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      obMat.uniforms.uTime.value = ctx.time;
      obMat.uniforms.uTravelZ.value = ctx.travelZ;
      obMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      obMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      dust.material.uniforms.uTime.value = ctx.time;
      dust.material.uniforms.uTravelZ.value = ctx.travelZ;
      dust.material.uniforms.uBoost.value = ctx.boost;
      dust.material.uniforms.uPortalPos.value.copy(ctx.portalPos);
      dust.material.uniforms.uPortalOpen.value = ctx.portalOpen;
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

// ---------------------------------------------------------------------------
// WORLD 9: VOLCANIC RIFT (Blackbody Magma River, Giant's Causeway Basalt Cliffs & Underlit Ash Plumes)
// ---------------------------------------------------------------------------
function createVolcanicRiftWorld(NOISE_GLSL, createStreakField) {
  const scene = new Scene();

  // Procedural seamless 256x256 fractured volcanic basalt normal & cavity detail map
  function createVolcanicRockMaps(size = 256) {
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
        const r1 = 1.0 - Math.abs(tnoise(u, v, 6, 3.1) * 2 - 1);
        const r2 = 1.0 - Math.abs(tnoise(u + 0.27, v + 0.41, 13, 7.9) * 2 - 1);
        const r3 = 1.0 - Math.abs(tnoise(u * 0.8 + v * 0.6, v * 0.8 - u * 0.6, 26, 13.7) * 2 - 1);
        const g = tnoise(u, v, 56, 21.3);
        const crack = Math.min(r1, r2);
        hBuf[y * size + x] = (r1 * r1 * 0.38 + r2 * r2 * 0.30 + r3 * 0.20 + g * 0.12) - Math.max(0, 0.20 - crack) * 1.4;
      }
    }
    const normData = new Uint8Array(size * size * 4);
    const detData = new Uint8Array(size * size * 4);
    const str = 5.8;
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
        const hC = hBuf[y * size + x];
        detData[i4]     = Math.round(Math.max(0, Math.min(1, hC)) * 255);
        detData[i4 + 1] = Math.round(Math.max(0, Math.min(1, 0.32 + hC * 0.85)) * 255);
        detData[i4 + 2] = Math.round(tnoise(x / size, y / size, 64, 31.1) * 255);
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
  const volcMaps = createVolcanicRockMaps(256);

  // 1. Volumetric Volcanic Ash-Cloud Sky underlit crimson-orange by the magma trench below + volcanic lightning!
  const skyGeo = new SphereGeometry(650, 44, 28);
  const skyMat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSkyZenith: { value: new Color(0.015, 0.012, 0.018) },
      uSkyHorizon: { value: new Color(0.28, 0.08, 0.03) },
      uAshDark: { value: new Color(0.025, 0.022, 0.026) },
      uSmokeCol: { value: new Color(0.22, 0.07, 0.03) },
      uLavaMid: { value: new Color(2.10, 0.48, 0.04) },
      uLavaGlow: { value: 1.15 },
      uLightning: { value: 0.85 },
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
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform vec3 uAshDark;
      uniform vec3 uSmokeCol;
      uniform vec3 uLavaMid;
      uniform float uLavaGlow;
      uniform float uLightning;
      varying vec3 vDir;
      ${NOISE_GLSL}

      float sampleAshCloud(vec3 p, float hFrac, float t, float travelZ) {
        if (hFrac <= 0.0 || hFrac >= 1.0) return 0.0;
        vec2 q = (p.xz + vec2(t * 18.0, -travelZ * 10.0)) * 0.00095;
        float macro = fbm2(q * 0.65 + vec2(2.1, -3.4));
        float body3 = fbm3(vec3(q * 1.55, hFrac * 1.6));
        float raw = smoothstep(0.24, 0.76, mix(macro, body3, 0.48));
        float cov = smoothstep(0.26, 0.62, raw);
        if (cov <= 0.001) return 0.0;
        float topH = 0.30 + 0.70 * cov;
        float d = cov * smoothstep(0.0, 0.14, hFrac) * smoothstep(topH, topH * 0.36, hFrac);
        if (d <= 0.001) return 0.0;
        float p1 = fbm3(vec3(q * 3.6 + vec2(0.0, t * 0.024), hFrac * 3.8));
        float p2 = 1.0 - abs(vnoise3(vec3(q * 8.0, hFrac * 7.5)) * 2.0 - 1.0);
        float erode = ((1.0 - p1) * 0.58 + p2 * 0.42) * (0.45 + 0.25 * hFrac);
        return clamp((d - erode * (1.0 - d * 0.48)) * 2.15, 0.0, 1.0);
      }

      void main() {
        vec3 d = normalize(vDir);
        float elev = max(d.y, 0.0);
        vec3 col = mix(uSkyHorizon, uSkyZenith, pow(clamp(elev * 1.9, 0.0, 1.0), 0.55));
        // Fiery caldera glow along the horizon
        col += uLavaMid * 0.24 * exp(-abs(d.y) * 9.5) * uLavaGlow;

        if (d.y > -0.01) {
          float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          const float PLANET_R = 14000.0;
          float h0 = 155.0;
          float h1 = 560.0;
          float b = PLANET_R * d.y;
          float t0 = -b + sqrt(max(b * b + 2.0 * PLANET_R * h0 + h0 * h0, 0.0));
          float t1 = min(-b + sqrt(max(b * b + 2.0 * PLANET_R * h1 + h1 * h1, 0.0)), 4400.0);

          float fl = sin(uTime * 2.3) * sin(uTime * 6.1 + 1.4) * sin(uTime * 14.7);
          float flashPulse = smoothstep(0.62, 0.95, fl) * uLightning;

          if (t1 > t0 + 1.0) {
            const int STEPS = 22;
            float dt = (t1 - t0) / float(STEPS);
            vec3 accum = vec3(0.0);
            float trans = 1.0;
            for (int i = 0; i < STEPS; i++) {
              if (trans < 0.025) break;
              float t = t0 + (float(i) + ign) * dt;
              vec3 p = d * t;
              float alt = length(p + vec3(0.0, PLANET_R, 0.0)) - PLANET_R;
              float hFrac = clamp((alt - h0) / (h1 - h0), 0.0, 1.0);
              float dens = sampleAshCloud(p, hFrac, uTime, uTravelZ);
              if (dens > 0.003) {
                float stepA = 1.0 - exp(-dens * 0.025 * dt);
                // Ash clouds are UNDERLIT by the molten magma river below, dark soot on top!
                float underLit = pow(1.0 - hFrac, 1.75) * exp(-abs(p.x) * 0.00075);
                vec3 cloudCol = mix(uAshDark, uSkyHorizon * 0.85 + uLavaMid * 0.36 * uLavaGlow, clamp(underLit * 1.15, 0.0, 1.0));
                if (flashPulse > 0.01) {
                  float boltCell = smoothstep(0.54, 0.90, vnoise2(p.xz * 0.0011 + vec2(floor(uTime * 0.9) * 3.7)));
                  cloudCol += vec3(0.95, 0.85, 1.25) * flashPulse * boltCell * 2.8;
                }
                float aerial = (1.0 - exp(-t * 0.00022)) * 0.62;
                cloudCol = mix(cloudCol, uSkyHorizon * 0.9, aerial);
                accum += trans * stepA * cloudCol;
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

  // 2. Winding Blackbody Molten Magma River & Jagged Basalt Rift Canyon (smooth normals + triplanar rock maps!)
  const VOLCANIC_HEIGHT_GLSL = /* glsl */ `
    float ridgedBasalt(vec2 p) {
      float v = 0.0;
      float a = 0.54;
      mat2 r = mat2(0.80, -0.60, 0.60, 0.80);
      for (int i = 0; i < 4; i++) {
        float n = 1.0 - abs(vnoise2(p) * 2.0 - 1.0);
        v += n * n * a;
        p = r * p * 2.08 + vec2(7.3, 13.1);
        a *= 0.48;
      }
      return v;
    }

    float evalVolcanicHeight(vec2 wuv, float zLocal, float canyonWidth, out float riverMask) {
      float riverCenter = sin(wuv.y * 0.015) * 10.5 + cos(wuv.y * 0.031 + 0.8) * 3.8;
      float dx = abs(wuv.x - riverCenter) / max(canyonWidth, 0.55);
      float riverW = 7.5 + fbm2(wuv * 0.020) * 6.5;

      riverMask = 1.0 - smoothstep(riverW * 0.68, riverW * 1.42, dx);

      float sideCut = smoothstep(0.25, 0.78, fbm2(vec2(wuv.x * 0.014, wuv.y * 0.022 + mix(1.1, 4.2, smoothstep(-18.0, 18.0, wuv.x)))));
      float walls = smoothstep(10.0, 52.0, dx) * (0.55 + 0.60 * sideCut);
      float safeCorridor = smoothstep(11.0, 25.0, abs(wuv.x));

      float crags = ridgedBasalt(wuv * 0.016) * 52.0 * walls * (0.22 + 0.78 * safeCorridor);
      float floorBump = fbm2(wuv * 0.055) * 3.2 * (1.0 - riverMask * 0.90);

      // Full constant crag height at all distances (dissolve smoothly into sky horizon without rising)
      float y = -12.4 + (crags + floorBump);
      // Flat glowing molten magma river channel down the rift floor
      y = mix(y, -12.25, riverMask);
      return y;
    }

    // Shared 3D volumetric rising volcanic steam/vapour plumes + sulfurous heat smoke over the magma trench
    float sampleHeatSmoke(vec3 p, float t, float travelZ, out float steamFrac) {
      float topY = 12.0;
      steamFrac = 0.0;
      if (p.y > topY) return 0.0;
      float hFrac = clamp((p.y + 13.0) / (topY + 13.0), 0.0, 1.0);
      float wz = p.z - travelZ;
      float rc = sin(wz * 0.015) * 10.5 + cos(wz * 0.031 + 0.8) * 3.8;
      float riverBand = exp(-max(abs(p.x - rc) - 6.0, 0.0) * 0.085);

      float nAmb = vnoise3(vec3(p.x * 0.026 + t * 0.04, p.y * 0.065 - t * 0.08, wz * 0.026));
      float ambSmoke = smoothstep(0.28, 0.80, nAmb) * pow(1.0 - hFrac, 1.45);

      vec3 sp = vec3(p.x * 0.052 + sin(p.y * 0.16 + t * 0.6) * 0.35, p.y * 0.095 - t * 0.28, wz * 0.052);
      float nWisp = fbm3(sp + vec3(nAmb * 0.65, -t * 0.12, nAmb * 0.45));
      float wisp = smoothstep(0.42, 0.78, nWisp) * pow(1.0 - hFrac, 1.25) * (0.25 + 0.95 * riverBand);

      float total = ambSmoke * 0.55 + wisp * 1.25;
      steamFrac = clamp(wisp / max(total, 0.001), 0.0, 1.0);
      return total;
    }
  `;

  const floorGeo = new PlaneGeometry(940, 660, 240, 190);
  floorGeo.rotateX(-Math.PI / 2);
  const floorMat = new ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSkyHorizon: { value: new Color(0.28, 0.08, 0.03) },
      uAshDark: { value: new Color(0.025, 0.022, 0.026) },
      uSmokeCol: { value: new Color(0.22, 0.07, 0.03) },
      uLavaCold: { value: new Color(0.68, 0.05, 0.01) },
      uLavaMid: { value: new Color(2.10, 0.48, 0.04) },
      uLavaHot: { value: new Color(3.4, 2.35, 0.85) },
      uLavaGlow: { value: 1.15 },
      uCrustCover: { value: 0.48 },
      uCanyonWidth: { value: 1.0 },
      uLavaScale: { value: 1.0 },
      uLavaCrack: { value: 1.0 },
      uLavaSpeed: { value: 1.0 },
      uLavaSeed: { value: new Vector2(0, 0) },
      uOutcrops: { value: Array.from({ length: 28 }, () => new Vector4(0, -999, 1, 1)) },
      uRockNormal: { value: volcMaps.normalMap },
      uRockDetail: { value: volcMaps.detailMap },
    },
    vertexShader: /* glsl */ `
      uniform float uTravelZ;
      uniform float uCanyonWidth;
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying float vZLocal;
      varying float vRiver;
      ${NOISE_GLSL}
      ${VOLCANIC_HEIGHT_GLSL}

      void main() {
        const float cellZ = 660.0 / 190.0;
        float zFrac = mod(uTravelZ, cellZ);
        vec3 p = position;
        p.z += zFrac - 300.0;
        vec2 wuv = vec2(p.x, p.z - uTravelZ);

        float riverMask;
        p.y = evalVolcanicHeight(wuv, p.z, uCanyonWidth, riverMask);

        vWuv = wuv;
        vZLocal = p.z;
        vRiver = riverMask;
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
      uniform vec3 uSkyHorizon;
      uniform vec3 uAshDark;
      uniform vec3 uSmokeCol;
      uniform vec3 uLavaCold;
      uniform vec3 uLavaMid;
      uniform vec3 uLavaHot;
      uniform float uLavaGlow;
      uniform float uCrustCover;
      uniform float uCanyonWidth;
      uniform float uLavaScale;
      uniform float uLavaCrack;
      uniform float uLavaSpeed;
      uniform vec2 uLavaSeed;
      uniform vec4 uOutcrops[28];
      uniform sampler2D uRockNormal;
      uniform sampler2D uRockDetail;
      varying vec3 vWorldPos;
      varying vec2 vWuv;
      varying float vZLocal;
      varying float vRiver;
      ${NOISE_GLSL}
      ${VOLCANIC_HEIGHT_GLSL}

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

      // True blackbody incandescent magma color ramp (dark crust -> deep cherry -> saturated magma orange -> hot gold core)
      vec3 evalBlackbody(float temp) {
        vec3 c = mix(vec3(0.0), uLavaCold * 0.88, smoothstep(0.06, 0.34, temp));
        c = mix(c, uLavaMid * 0.58, smoothstep(0.32, 0.72, temp));
        c = mix(c, uLavaHot * 0.44, smoothstep(0.76, 0.99, temp));
        return c;
      }

      // 2D cellular Voronoi returning (distance-to-plate-border, cellHash) for fractured lava crust rafts
      vec2 lavaHash2(vec2 p) {
        vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
        p3 += dot(p3, p3.yzx + 33.33);
        return fract((p3.xx + p3.yz) * p3.zy);
      }

      vec2 lavaVoronoi(vec2 p) {
        vec2 n = floor(p);
        vec2 f = fract(p);
        float d1 = 8.0;
        float d2 = 8.0;
        float cid = 0.0;
        for (int j = -1; j <= 1; j++) {
          for (int i = -1; i <= 1; i++) {
            vec2 g = vec2(float(i), float(j));
            vec2 o = lavaHash2(n + g);
            vec2 r = g + 0.15 + 0.70 * o - f;
            float d = dot(r, r);
            if (d < d1) {
              d2 = d1;
              d1 = d;
              cid = o.x;
            } else if (d < d2) {
              d2 = d;
            }
          }
        }
        return vec2(sqrt(d2) - sqrt(d1), cid);
      }

      void main() {
        vec3 V = normalize(cameraPosition - vWorldPos);
        float dist = length(vWorldPos.xz - cameraPosition.xz);

        // Smooth exact terrain normal via heightfield finite differences (skip on flat lava river!)
        vec3 baseN = vec3(0.0, 1.0, 0.0);
        if (vRiver < 0.85) {
          float eps = 0.65 + dist * 0.002;
          float rC, rX, rZ;
          float hC = evalVolcanicHeight(vWuv, vZLocal, uCanyonWidth, rC);
          float hX = evalVolcanicHeight(vWuv + vec2(eps, 0.0), vZLocal, uCanyonWidth, rX);
          float hZ = evalVolcanicHeight(vWuv + vec2(0.0, eps), vZLocal, uCanyonWidth, rZ);
          baseN = normalize(vec3(hC - hX, eps, hC - hZ));
        }

        vec3 tp = vec3(vWuv.x, vWorldPos.y, vWuv.y);
        vec4 det1 = sampleTriDetail(tp, baseN, 0.048);
        vec4 det2 = sampleTriDetail(tp, baseN, 0.16);
        vec3 n1 = sampleTriNormal(tp, baseN, 0.048);
        vec3 n2 = sampleTriNormal(tp, baseN, 0.16);
        vec3 N = normalize(mix(baseN, normalize(n1 * 0.58 + n2 * 0.42), 0.84));

        float ao = pow(det1.g * 0.58 + det2.g * 0.42, 1.45);
        float cav = det1.r * 0.55 + det2.r * 0.45;

        // 1. Craggy charred volcanic basalt / obsidian scree canyon walls
        vec3 basalt = mix(vec3(0.012, 0.012, 0.015), vec3(0.068, 0.060, 0.056), smoothstep(0.24, 0.80, cav)) * (0.36 + 0.76 * ao);

        // Upward & inward magma trench bounce GI: strong near-field radiance right along the riverbanks, falling off up the dark cliffs
        float riverCenter = sin(vWuv.y * 0.015) * 10.5 + cos(vWuv.y * 0.031 + 0.8) * 3.8;
        float distFromRiver = max(abs(vWuv.x - riverCenter) - 8.5, 0.0);
        float hAboveLava = max(vWorldPos.y + 12.2, 0.0);
        vec3 toRiver = normalize(vec3(riverCenter - vWuv.x, -12.4 - vWorldPos.y, 0.0));
        float ndlLava = max(dot(N, toRiver), 0.0);
        float wrapLava = clamp(dot(N, toRiver) * 0.5 + 0.5, 0.0, 1.0);
        float heightAtten = exp(-hAboveLava * 0.058);
        float distRiverAtten = exp(-distFromRiver * 0.028);
        float nearField = exp(-hAboveLava * 0.15) * exp(-distFromRiver * 0.075);
        float flicker = 0.90 + 0.10 * sin(uTime * 3.8 + vWuv.y * 0.06);

        // Analytic shadows & contact AO cast by the 28 basalt cliff outcrops blocking the lava river light
        float lavaShadow = 1.0;
        float outcropAO = 1.0;
        if (vRiver < 0.75 && heightAtten > 0.025 && distRiverAtten > 0.025) {
          float relX = vWuv.x - riverCenter;
          float absRelX = abs(relX);
          float sideSign = sign(relX);
          for (int i = 0; i < 28; i++) {
            vec4 oc = uOutcrops[i];
            float dz = vWorldPos.z - oc.y;
            if (abs(dz) > 26.0) continue;
            float ocRelX = oc.x;
            float ocR = oc.z;
            // Deep contact shadow directly around the outcrop base where columns emerge from the volcanic bank
            float dFoot = length(vec2(relX - ocRelX, dz));
            outcropAO = min(outcropAO, smoothstep(ocR * 0.45, ocR * 1.45, dFoot) * 0.88 + 0.12);
            // Cast shadow away from the lava river onto the canyon slope behind the basalt cliff
            if (ocRelX * sideSign > 0.0 && absRelX > abs(ocRelX) - ocR * 0.35) {
              float behind = absRelX - abs(ocRelX);
              float shadowLen = oc.w * 1.65;
              if (behind < shadowLen) {
                float penumbra = ocR * (1.05 + behind * 0.032);
                float lateral = smoothstep(penumbra * 0.55, penumbra * 1.25, abs(dz));
                float fadeEnd = smoothstep(shadowLen * 0.35, shadowLen, behind);
                float sh = clamp(max(lateral, fadeEnd), 0.14, 1.0);
                lavaShadow = min(lavaShadow, sh);
              }
            }
          }
        }

        vec3 lavaBounce = (uLavaMid * (0.28 + 1.15 * ndlLava) * heightAtten * distRiverAtten * uLavaGlow * flicker * 1.15
          + (uLavaMid * 0.85 + uLavaCold * 0.65) * (0.45 * wrapLava + 1.45 * ndlLava) * nearField * uLavaGlow * flicker * 2.2) * lavaShadow;

        vec3 skyAmb = mix(uAshDark * 0.8, uSkyHorizon * 0.42, clamp(N.y * 0.5 + 0.5, 0.0, 1.0)) * outcropAO;
        vec3 H = normalize(toRiver + V);
        float obsidianSpec = pow(max(dot(N, H), 0.0), 28.0) * (0.42 * heightAtten * distRiverAtten + 0.95 * nearField) * lavaShadow;
        float bankRim = pow(1.0 - max(dot(N, V), 0.0), 3.0) * nearField * (0.35 + 0.65 * ndlLava) * lavaShadow;
        vec3 col = (basalt * (skyAmb + lavaBounce) + uLavaMid * (obsidianSpec * ao + bankRim * 0.55) * uLavaGlow) * (0.22 + 0.78 * outcropAO);

        // Crisp narrow magma fissures seeping through fractured lower canyon basalt (skip when far from banks!)
        float bankProx = smoothstep(-5.5, -12.1, vWorldPos.y) * exp(-abs(vWuv.x - riverCenter) * 0.045) * (1.0 - vRiver);
        if (bankProx > 0.015) {
          vec2 warpVein = vWuv * 0.14 + vec2(fbm2(vWuv * 0.085), fbm2(vWuv * 0.085 + vec2(5.2, 1.3))) * 1.35;
          float crackA = 1.0 - smoothstep(0.0, 0.028, abs(fbm2(warpVein) - 0.5));
          float crackB = 1.0 - smoothstep(0.0, 0.022, abs(fbm2(warpVein * 2.1 + vec2(3.7, -2.4)) - 0.5));
          float rockMask = smoothstep(0.28, 0.78, 1.0 - cav);
          float bankVein = (crackA * 0.75 + crackB * 0.45) * (0.45 + 0.55 * rockMask) * bankProx;
          col += evalBlackbody(clamp(bankVein * 0.92, 0.0, 0.95)) * bankVein * uLavaGlow * 0.95;
        }

        // 2. Winding Molten Magma River with Cracked Polygonal Basalt Rafts, Ropy Pahoehoe Folds & Blackbody Fissures
        if (vRiver > 0.005) {
          // Organic jagged shoreline mask so cooled rock tongues intrude naturally into the river edge
          float edgeNoise = fbm2(vWuv * 0.16) * 0.28 + fbm2(vWuv * 0.42) * 0.12 - 0.18;
          float riverEdge = smoothstep(0.05, 0.34, vRiver + edgeNoise);
          float riverCore = smoothstep(0.18, 0.85, vRiver);

          // Poiseuille laminar flow shear: river center advects faster than the cooling banks
          float shearSpeed = (0.055 + 0.095 * riverCore) * uLavaSpeed;
          vec2 advUV = vWuv * vec2(0.105, 0.068) * uLavaScale + vec2(0.0, uTime * shearSpeed) + uLavaSeed;
          vec2 warp = vec2(fbm2(advUV * 1.15), fbm2(advUV * 1.15 + vec2(4.7, -3.1))) - 0.5;
          vec2 pLava = advUV + warp * 1.45;

          // Primary polygonal crust plates tearing apart along glowing Voronoi fissures
          vec2 vor1 = lavaVoronoi(pLava * 1.65);
          // Secondary finer stress cracks inside larger slabs
          vec2 vor2 = lavaVoronoi(pLava * 3.8 + warp * 0.9);
          // Stretched ropy pahoehoe billows + viscous magma swells/blisters
          float ropePhase = pLava.y * 20.0 + warp.x * 10.0 + fbm2(pLava * 4.2) * 5.5;
          float ropeRidge = 0.5 + 0.5 * sin(ropePhase);
          float blisterC = fbm2(pLava * 5.6 + vec2(0.0, uTime * 0.18));

          // Plate crust thickness: thicker near river banks & on darker slabs, torn open in center currents
          float plateFrac = smoothstep(0.03, 0.24, vor1.x);
          float slabBias = (vor1.y - 0.5) * 0.28;
          float crustCov = clamp(uCrustCover * 0.85 + (1.0 - riverCore) * 0.26 + slabBias, 0.15, 0.92);
          float isCrust = smoothstep(1.0 - crustCov - 0.12, 1.0 - crustCov + 0.16, plateFrac);

          // Narrow blazing cracks between polygonal rafts + fine secondary fracture lines
          float crackW = mix(0.055, 0.135, riverCore) * (1.15 - uCrustCover * 0.45) * uLavaCrack;
          float mainCrack = 1.0 - smoothstep(0.0, crackW, vor1.x);
          float subCrack = (1.0 - smoothstep(0.0, 0.055, vor2.x)) * (0.45 + 0.45 * riverCore);
          float openChannel = (1.0 - isCrust) * (0.45 + 0.45 * riverCore) * (0.65 + 0.35 * ropeRidge);

          // 3D sculpted bump normal combining domed crust pillows, ropy pahoehoe folds, blisters & rock micro-normal
          float pillowH = smoothstep(0.0, 0.22, vor1.x) * 0.72 + ropeRidge * 0.34 + blisterC * 0.65;
          float dHdx = cos(ropePhase) * 0.32 * warp.x + dFdx(pillowH) * 8.5;
          float dHdz = cos(ropePhase) * 0.62 + dFdy(pillowH) * 8.5;
          vec3 microN = texture2D(uRockNormal, pLava * 2.2).xyz * 2.0 - 1.0;
          vec3 crustN = normalize(vec3(
            -dHdx + microN.x * 0.55,
            1.0,
            -dHdz + microN.y * 0.55
          ));

          // Glowing 3D bumps: steep pillow rims, ropy fold flanks & blistered crests radiate & reflect hot magma light!
          float bumpSlope = clamp(length(crustN.xz) * 1.45, 0.0, 1.0);
          float bumpCrest = smoothstep(0.50, 0.86, blisterC * 0.62 + ropeRidge * 0.38);
          float crustFresnel = pow(1.0 - max(dot(crustN, V), 0.0), 2.6);
          vec3 Lglow = normalize(vec3(-crustN.x * 0.6, 0.42, -0.85));
          float bumpSpec = pow(max(dot(crustN, normalize(Lglow + V)), 0.0), 18.0);
          float bumpRimGlow = (bumpSlope * 0.65 + bumpCrest * 0.55) * (0.45 + 0.55 * riverCore);

          float temp = clamp(
            (openChannel * 0.64 + pow(mainCrack, 1.55) * (0.78 + 0.34 * riverCore) + subCrack * 0.44 + bumpCrest * 0.14 * (1.0 - plateFrac * 0.72)) * (0.82 + 0.18 * uLavaGlow),
            0.0, 1.0
          );

          // Charred dark obsidian-basalt pahoehoe rafts floating starkly over blazing incandescent magma fissures!
          vec3 crustCol = vec3(0.011, 0.010, 0.014) * (0.45 + 0.90 * det2.r) * (0.62 + 0.48 * ropeRidge)
            + uSkyHorizon * (0.12 * crustFresnel + 0.10 * bumpSpec)
            + uLavaCold * (0.18 * bumpRimGlow + 0.14 * (1.0 - plateFrac) + 0.10 * subCrack) * uLavaGlow
            + uLavaMid * (0.20 * bumpSpec + 0.16 * bumpSlope * crustFresnel) * (1.0 - plateFrac * 0.62) * uLavaGlow;

          vec3 magmaCol = mix(crustCol, evalBlackbody(temp) + uLavaMid * bumpSpec * 0.18, smoothstep(0.24, 0.56, temp));
          col = mix(col, magmaCol, riverEdge);
        }

        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          col += (basalt * 1.8 + vec3(0.05)) * uAccent * clamp(dot(N, toP / max(pDist, 0.001)) * 0.6 + 0.4, 0.0, 1.0) * exp(-pDist * 0.012) * uPortalOpen;
        }

        // 3. True 16-step Raymarched Volumetric Rising Steam/Vapour & Sulfurous Smoke over the magma trench
        vec3 rd = normalize(vWorldPos - cameraPosition);
        float tHit = length(vWorldPos - cameraPosition);
        float tMaxS = min(tHit, 460.0);
        float tMinS = 6.0;
        if (rd.y < -0.001 && cameraPosition.y > 12.0) tMinS = max(tMinS, (12.0 - cameraPosition.y) / rd.y);
        else if (rd.y > 0.001 && cameraPosition.y < 12.0) tMaxS = min(tMaxS, (12.0 - cameraPosition.y) / rd.y);
        if (tMaxS > tMinS + 1.0 && (cameraPosition.y < 12.0 || vWorldPos.y < 12.0)) {
          float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          const int S_STEPS = 11;
          float sdt = (tMaxS - tMinS) / float(S_STEPS);
          vec3 sAccum = vec3(0.0);
          float sTrans = 1.0;
          for (int i = 0; i < S_STEPS; i++) {
            if (sTrans < 0.08) break;
            float st = tMinS + (float(i) + ign) * sdt;
            vec3 sp = cameraPosition + rd * st;
            float steamFrac;
            float sd = sampleHeatSmoke(sp, uTime, uTravelZ, steamFrac);
            if (sd > 0.005) {
              float stepA = 1.0 - exp(-sd * (0.015 + 0.014 * steamFrac) * sdt);
              float sh = clamp((sp.y + 12.5) / 24.5, 0.0, 1.0);
              float sWz = sp.z - uTravelZ;
              float sRC = sin(sWz * 0.015) * 10.5 + cos(sWz * 0.031 + 0.8) * 3.8;
              float overLava = exp(-max(abs(sp.x - sRC) - 7.0, 0.0) * 0.065) * pow(1.0 - sh, 1.65);
              // Dark sulfurous smoke + brighter translucent warm-lit rising steam/vapour wisps
              vec3 smokeC = mix(uSmokeCol * 1.1 + uLavaMid * (0.22 + 0.45 * overLava) * uLavaGlow, uAshDark * 1.35, pow(sh, 0.82));
              vec3 steamC = mix(
                uSkyHorizon * 0.95 + uLavaMid * (0.30 + 0.50 * overLava) * uLavaGlow + vec3(0.14, 0.11, 0.10),
                uSkyHorizon * 0.65 + vec3(0.10, 0.09, 0.10),
                pow(sh, 0.72)
              );
              vec3 sCol = mix(smokeC, steamC, steamFrac * 0.82);
              sAccum += sTrans * stepA * sCol;
              sTrans *= (1.0 - stepA);
            }
          }
          col = col * sTrans + sAccum;
        }

        // Horizon caldera haze matching exact skyMat horizon color (uSkyHorizon + caldera glow)
        vec3 horizonFog = uSkyHorizon + uLavaMid * 0.24 * exp(-abs(rd.y) * 9.5) * uLavaGlow;
        float fog = smoothstep(145.0, 520.0, dist);
        gl_FragColor = vec4(mix(col, horizonFog, fog), 1.0);
      }
    `,
  });
  const floorMesh = new Mesh(floorGeo, floorMat);
  floorMesh.renderOrder = 0;
  scene.add(floorMesh);

  // 3. Icelandic Columnar Basalt Cliff Outcrops (tightly packed 2-ring honeycomb hex prisms with fractured chiseled tops!)
  function createBasaltPrismGeo() {
    const pos = [];
    const sides = 6;
    const topY = [];
    const botX = [], botZ = [], topX = [], topZ = [], bevX = [], bevZ = [];
    // Slight natural diagonal cleavage across the top fracture plane (no flat skyscraper roofs)
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      const c = Math.cos(a), s = Math.sin(a);
      botX.push(c); botZ.push(s);
      topX.push(c * 0.96); topZ.push(s * 0.96);
      bevX.push(c * 0.84); bevZ.push(s * 0.84);
      topY.push(0.95 + 0.065 * c - 0.035 * s);
    }
    const pushTri = (a, b, c) => pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    const capCenter = [0, 0.975, 0];
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      // Outward CCW winding (note (cos a, sin a) winds CW around +Y, so swap i/j)
      const b0 = [botX[j], 0, botZ[j]];
      const b1 = [botX[i], 0, botZ[i]];
      const t0 = [topX[j], topY[j] - 0.045, topZ[j]];
      const t1 = [topX[i], topY[i] - 0.045, topZ[i]];
      const v0 = [bevX[j], topY[j], bevZ[j]];
      const v1 = [bevX[i], topY[i], bevZ[i]];
      // Main vertical basalt facet
      pushTri(b0, b1, t1);
      pushTri(b0, t1, t0);
      // Chiseled upper fracture bevel
      pushTri(t0, t1, v1);
      pushTri(t0, v1, v0);
      // Cleaved top cap
      pushTri(v0, v1, capCenter);
    }
    const g = new BufferGeometry();
    g.setAttribute("position", new Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    return g;
  }
  const colGeo = createBasaltPrismGeo();

  // Exact 2-ring hexagonal honeycomb axial offsets (19 tightly interlocking columns per outcrop)
  const HEX_OFFSETS = [[0, 0]];
  const hexDirs = [[1, 0], [0, 1], [-1, 1], [-1, 0], [0, -1], [1, -1]];
  for (let ring = 1; ring <= 2; ring++) {
    let q = ring, r = 0;
    for (let d = 0; d < 6; d++) {
      for (let s = 0; s < ring; s++) {
        HEX_OFFSETS.push([q, r]);
        q += hexDirs[(d + 2) % 6][0];
        r += hexDirs[(d + 2) % 6][1];
      }
    }
  }

  const basaltClusters = 28;
  const colsPerCluster = HEX_OFFSETS.length; // 19
  const colCount = basaltClusters * colsPerCluster;
  const colMesh = new InstancedMesh(colGeo, null, colCount);
  colMesh.frustumCulled = false;
  colMesh.renderOrder = 2;

  const cPos = new Float32Array(colCount * 4); // x, y, z, seed
  const cDim = new Float32Array(colCount * 3); // rad, height, yaw
  const cAO = new Float32Array(colCount * 2);  // riverExposure, creviceAO
  const outcropMeta = [];
  const dummy = new Object3D();
  let ci = 0;
  for (let b = 0; b < basaltClusters; b++) {
    const side = b % 2 === 0 ? 1 : -1;
    // Anchor basalt outcrops right along the visible inner canyon flanks stepping up from the riverbanks
    const bx = side * (17.5 + Math.pow(Math.random(), 0.9) * 18.0);
    const bz = -500 + (b / basaltClusters) * 525 + (Math.random() - 0.5) * 14.0;
    const baseR = 1.25 + Math.random() * 0.55;
    const baseH = 19.0 + Math.random() * 16.0;
    const clusterYaw = (b % 3) * (Math.PI / 6);
    const cy = Math.cos(clusterYaw), sy = Math.sin(clusterYaw);
    const pitch = baseR * 1.74;
    outcropMeta.push({ x: bx, z: bz, rad: baseR * 4.4, h: baseH });

    for (let k = 0; k < colsPerCluster; k++) {
      const [hq, hr] = HEX_OFFSETS[k];
      const lx = pitch * (hq + hr * 0.5);
      const lz = pitch * (hr * 0.8660254);
      const xOff = lx * cy - lz * sy;
      const zOff = lx * sy + lz * cy;
      // Step heights naturally downward toward the lava river so outcrops hug the canyon slope like real terraced basalt cliffs
      const distRing = Math.max(Math.abs(hq), Math.abs(hr), Math.abs(hq + hr));
      const slopeStep = Math.max(0.28, 0.92 + (xOff * side) * 0.055 - distRing * 0.14);
      const stepJitter = 0.72 + Math.random() * 0.44;

      cPos[ci * 4] = bx + xOff;
      cPos[ci * 4 + 1] = -18.5;
      cPos[ci * 4 + 2] = bz + zOff;
      cPos[ci * 4 + 3] = Math.random() * 100.0;

      cDim[ci * 3] = baseR * (0.94 + Math.random() * 0.10);
      cDim[ci * 3 + 1] = baseH * slopeStep * stepJitter;
      cDim[ci * 3 + 2] = clusterYaw + Math.floor(Math.random() * 6) * (Math.PI / 3);

      // Front-row columns facing the river get full direct lava exposure; back-row columns are shadowed by front rows
      const riverSideNorm = Math.max(-1, Math.min(1, (-xOff * side) / (pitch * 2.0)));
      cAO[ci * 2] = 0.25 + 0.75 * Math.max(0, Math.min(1, riverSideNorm * 0.5 + 0.55));
      cAO[ci * 2 + 1] = distRing === 0 ? 0.55 : (distRing === 1 ? 0.74 : 0.95);

      dummy.position.set(0, 0, 0);
      dummy.updateMatrix();
      colMesh.setMatrixAt(ci, dummy.matrix);
      ci++;
    }
  }
  colGeo.setAttribute("aColPos", new InstancedBufferAttribute(cPos, 4));
  colGeo.setAttribute("aColDim", new InstancedBufferAttribute(cDim, 3));
  colGeo.setAttribute("aColAO", new InstancedBufferAttribute(cAO, 2));

  const colMat = new ShaderMaterial({
    transparent: true,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uSkyHorizon: { value: new Color(0.28, 0.08, 0.03) },
      uAshDark: { value: new Color(0.025, 0.022, 0.026) },
      uSmokeCol: { value: new Color(0.22, 0.07, 0.03) },
      uLavaMid: { value: new Color(2.10, 0.48, 0.04) },
      uLavaGlow: { value: 1.15 },
      uCanyonWidth: { value: 1.0 },
      uColumnScale: { value: 1.0 },
      uRockNormal: { value: volcMaps.normalMap },
      uRockDetail: { value: volcMaps.detailMap },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aColPos;
      attribute vec3 aColDim;
      attribute vec2 aColAO;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uColumnScale;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vNormal;
      varying float vSeed;
      varying vec2 vColAO;
      varying float vHFrac;

      void main() {
        float z = mod(aColPos.z + uTravelZ + 500.0, 525.0) - 500.0;
        float wz = z - uTravelZ;
        float riverCenter = sin(wz * 0.015) * 10.5 + cos(wz * 0.031 + 0.8) * 3.8;
        // Anchor each honeycomb outcrop relative to the winding river bank so all 19 hex columns stay flush!
        float x = riverCenter + aColPos.x;

        float cy = cos(aColDim.z), sy = sin(aColDim.z);
        vec3 sp = vec3(position.x * aColDim.x, position.y * aColDim.y * uColumnScale, position.z * aColDim.x);
        // Subtle natural geological lean away from the canyon center
        float lean = sign(aColPos.x) * 0.045 * position.y * aColDim.y;
        vec3 lp = vec3(sp.x * cy - sp.z * sy + lean, sp.y, sp.x * sy + sp.z * cy);
        vec3 n = normalize(vec3(normal.x * cy - normal.z * sy, normal.y, normal.x * sy + normal.z * cy));

        vec3 worldPos = vec3(x, aColPos.y, z) + lp;
        vWorldPos = worldPos;
        vObjPos = sp;
        vNormal = n;
        vSeed = aColPos.w;
        vColAO = aColAO;
        vHFrac = clamp(position.y, 0.0, 1.0);
        gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTravelZ;
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uAccent;
      uniform vec3 uSkyHorizon;
      uniform vec3 uAshDark;
      uniform vec3 uSmokeCol;
      uniform vec3 uLavaMid;
      uniform float uLavaGlow;
      uniform float uCanyonWidth;
      uniform sampler2D uRockNormal;
      uniform sampler2D uRockDetail;
      varying vec3 vWorldPos;
      varying vec3 vObjPos;
      varying vec3 vNormal;
      varying float vSeed;
      varying vec2 vColAO;
      varying float vHFrac;
      ${NOISE_GLSL}
      ${VOLCANIC_HEIGHT_GLSL}

      void main() {
        float farAlpha = smoothstep(-498.0, -420.0, vWorldPos.z);
        if (farAlpha < 0.005) discard;

        vec3 baseN = normalize(vNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 tp = vObjPos + vec3(vSeed * 4.7);

        // Object-locked triplanar basalt rock detail + crisp horizontal columnar cooling-joint fractures
        vec3 w = pow(abs(baseN), vec3(4.0));
        w /= max(w.x + w.y + w.z, 0.001);
        vec4 det = texture2D(uRockDetail, tp.zy * 0.14) * w.x + texture2D(uRockDetail, tp.xz * 0.14) * w.y + texture2D(uRockDetail, tp.xy * 0.14) * w.z;
        vec3 tX = texture2D(uRockNormal, tp.zy * 0.14).xyz * 2.0 - 1.0;
        vec3 tY = texture2D(uRockNormal, tp.xz * 0.14).xyz * 2.0 - 1.0;
        vec3 tZ = texture2D(uRockNormal, tp.xy * 0.14).xyz * 2.0 - 1.0;
        vec3 N = normalize(baseN + (vec3(0.0, tX.y, tX.x) * w.x + vec3(tY.x, 0.0, tY.y) * w.y + vec3(tZ.x, tZ.y, 0.0) * w.z) * 0.42);

        float joint = smoothstep(0.06, 0.012, abs(fract(vObjPos.y * 0.28 + vSeed * 0.1) - 0.5)) * (1.0 - step(0.7, abs(baseN.y)));
        vec3 basalt = mix(vec3(0.012, 0.012, 0.015), vec3(0.062, 0.056, 0.054), det.r) * (0.38 + 0.64 * pow(det.g, 1.35)) * (1.0 - joint * 0.50);

        // Directional magma river lighting + inter-column self-shadowing (front facets blaze, back faces & crevices drop into dark shadow)
        float wz = vWorldPos.z - uTravelZ;
        float riverCenter = sin(wz * 0.015) * 10.5 + cos(wz * 0.031 + 0.8) * 3.8;
        vec3 toRiver = normalize(vec3(riverCenter - vWorldPos.x, -12.6 - vWorldPos.y, 0.0));
        // Sharp cosine falloff so facets facing away from the lava river stay properly in shadow!
        float ndlLava = max(dot(N, toRiver), 0.0);
        float sideFacing = smoothstep(-0.15, 0.45, dot(baseN, toRiver));
        float hAbove = max(vWorldPos.y + 12.2, 0.0);
        float dRiver = max(abs(vWorldPos.x - riverCenter) - 9.0, 0.0);
        float hAtten = exp(-hAbove * 0.068);
        float xAtten = exp(-dRiver * 0.036);
        float nearCol = exp(-hAbove * 0.15) * exp(-dRiver * 0.068);
        float flicker = 0.88 + 0.12 * sin(uTime * 3.8 + wz * 0.06);

        // Exact terrain-intersection contact shadow right where the basalt columns emerge from the canyon slope
        float contactShadow = 1.0;
        if (vHFrac < 0.62) {
          float colRm;
          float groundY = evalVolcanicHeight(vec2(vWorldPos.x, wz), vWorldPos.z, uCanyonWidth, colRm);
          float hAboveGround = max(vWorldPos.y - groundY, 0.0);
          contactShadow = smoothstep(0.0, 3.2, hAboveGround) * 0.86 + 0.14;
        }

        // Inter-column crevice & self-shadow occlusion (stronger lower down inside the tight honeycomb)
        float creviceAO = mix(vColAO.y * 0.55, 1.0, smoothstep(0.15, 0.92, vHFrac)) * contactShadow;
        float riverVis = mix(vColAO.x, 1.0, smoothstep(0.45, 0.95, vHFrac)) * sideFacing * contactShadow;

        vec3 H = normalize(toRiver + V);
        float spec = pow(max(dot(N, H), 0.0), 34.0) * (0.34 * hAtten * xAtten + 0.55 * nearCol) * riverVis;
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.6);

        // Match canyon wall ambient, magma bounce & obsidian Fresnel
        vec3 skyAmb = mix(uAshDark * 0.8, uSkyHorizon * 0.42, clamp(N.y * 0.5 + 0.5, 0.0, 1.0)) * creviceAO;
        vec3 lavaGI = uLavaMid * (ndlLava * (0.85 * hAtten * xAtten + 1.45 * nearCol) + 0.06 * hAtten * xAtten) * riverVis * uLavaGlow * flicker;
        vec3 col = basalt * (skyAmb + lavaGI)
                 + uLavaMid * (spec + fresnel * 0.18 * nearCol * riverVis) * uLavaGlow;

        // Local point-light illumination on volcanic cliffs facing the portal
        if (uPortalOpen > 0.01) {
          vec3 toP = uPortalPos - vWorldPos;
          float pDist = length(toP);
          vec3 pDir = toP / max(pDist, 0.001);
          float pLit = max(dot(N, pDir), 0.0);
          float pSpec = pow(max(dot(N, normalize(pDir + V)), 0.0), 28.0) * step(0.0, dot(N, pDir));
          float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0011);
          col += (basalt * 3.8 * pLit + vec3(pSpec * 1.1)) * uAccent * pAtten * uPortalOpen;
        }

        // Exact shared sampleHeatSmoke() raymarch matching floorMat identically
        vec3 cRd = normalize(vWorldPos - cameraPosition);
        float cHit = length(vWorldPos - cameraPosition);
        float tMaxS = min(cHit, 460.0);
        float tMinS = 6.0;
        if (cRd.y < -0.001 && cameraPosition.y > 12.0) tMinS = max(tMinS, (12.0 - cameraPosition.y) / cRd.y);
        else if (cRd.y > 0.001 && cameraPosition.y < 12.0) tMaxS = min(tMaxS, (12.0 - cameraPosition.y) / cRd.y);
        if (tMaxS > tMinS + 1.0 && (cameraPosition.y < 12.0 || vWorldPos.y < 12.0)) {
          float cIgn = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          const int C_STEPS = 7;
          float cDt = (tMaxS - tMinS) / float(C_STEPS);
          vec3 vAccum = vec3(0.0);
          float vTrans = 1.0;
          for (int i = 0; i < C_STEPS; i++) {
            if (vTrans < 0.08) break;
            float ct = tMinS + (float(i) + cIgn) * cDt;
            vec3 cp = cameraPosition + cRd * ct;
            float steamFrac;
            float vd = sampleHeatSmoke(cp, uTime, uTravelZ, steamFrac);
            if (vd > 0.005) {
              float va = 1.0 - exp(-vd * (0.015 + 0.014 * steamFrac) * cDt);
              float ch = clamp((cp.y + 12.5) / 24.5, 0.0, 1.0);
              float cWz = cp.z - uTravelZ;
              float cRC = sin(cWz * 0.015) * 10.5 + cos(cWz * 0.031 + 0.8) * 3.8;
              float overLava = exp(-max(abs(cp.x - cRC) - 7.0, 0.0) * 0.065) * pow(1.0 - ch, 1.65);
              vec3 smokeC = mix(uSmokeCol * 1.1 + uLavaMid * (0.22 + 0.45 * overLava) * uLavaGlow, uAshDark * 1.35, pow(ch, 0.82));
              vec3 steamC = mix(
                uSkyHorizon * 0.95 + uLavaMid * (0.30 + 0.50 * overLava) * uLavaGlow + vec3(0.14, 0.11, 0.10),
                uSkyHorizon * 0.65 + vec3(0.10, 0.09, 0.10),
                pow(ch, 0.72)
              );
              vec3 vCol = mix(smokeC, steamC, steamFrac * 0.82);
              vAccum += vTrans * va * vCol;
              vTrans *= (1.0 - va);
            }
          }
          col = col * vTrans + vAccum;
        }

        // Exact same horizon caldera haze & sky-matched color as floorMat
        vec3 horizonFog = uSkyHorizon + uLavaMid * 0.24 * exp(-abs(cRd.y) * 9.5) * uLavaGlow;
        float dist = length(vWorldPos.xz - cameraPosition.xz);
        float fog = smoothstep(145.0, 520.0, dist);
        gl_FragColor = vec4(mix(col, horizonFog, fog), farAlpha);
      }
    `,
  });
  colMesh.material = colMat;
  scene.add(colMesh);

  // 4. Rising Glowing Volcanic Embers & Sparks
  const embers = createStreakField({
    count: 260,
    rMin: 3.5,
    rMax: 26,
    yOffset: -1.5,
    yScale: 0.72,
    baseLength: 2.2,
    baseWidth: 0.09,
    goldRatio: 0.88,
    speedScale: 1.25,
  });
  embers.mesh.renderOrder = 3;
  scene.add(embers.mesh);

  return {
    name: "volcanic",
    label: "Volcanic Rift",
    scene,
    applyVariation({ palette, dist }) {
      const lavaCold = dist.lavaCold ? new Color(...dist.lavaCold) : new Color(0.68, 0.05, 0.01);
      const lavaMid = dist.lavaMid ? new Color(...dist.lavaMid) : palette.accent.clone().multiplyScalar(1.4);
      const lavaHot = dist.lavaHot ? new Color(...dist.lavaHot) : palette.accentHot.clone().multiplyScalar(1.6);
      const skyZenith = dist.skyZenith ? new Color(...dist.skyZenith) : new Color(0.015, 0.012, 0.018);
      const skyHorizon = dist.skyHorizon ? new Color(...dist.skyHorizon) : new Color(0.28, 0.08, 0.03);
      const ashDark = dist.ashDark ? new Color(...dist.ashDark) : new Color(0.025, 0.022, 0.026);
      const smokeCol = dist.smokeCol ? new Color(...dist.smokeCol) : new Color(0.22, 0.07, 0.03);

      const lavaGlow = (dist.lavaGlow ?? 1.15) * (0.88 + Math.random() * 0.34);

      skyMat.uniforms.uAccent.value.copy(palette.accent);
      skyMat.uniforms.uSkyZenith.value.copy(skyZenith);
      skyMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      skyMat.uniforms.uAshDark.value.copy(ashDark);
      skyMat.uniforms.uLavaMid.value.copy(lavaMid);
      skyMat.uniforms.uLavaGlow.value = lavaGlow;
      skyMat.uniforms.uLightning.value = dist.lightning ?? 0.85;

      floorMat.uniforms.uAccent.value.copy(palette.accent);
      floorMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      floorMat.uniforms.uAshDark.value.copy(ashDark);
      floorMat.uniforms.uSmokeCol.value.copy(smokeCol);
      floorMat.uniforms.uLavaCold.value.copy(lavaCold);
      floorMat.uniforms.uLavaMid.value.copy(lavaMid);
      floorMat.uniforms.uLavaHot.value.copy(lavaHot);
      const canyonWidth = (dist.canyonWidth ?? 1.0) * (0.86 + Math.random() * 0.30);
      floorMat.uniforms.uLavaGlow.value = lavaGlow;
      floorMat.uniforms.uCrustCover.value = Math.min(0.84, Math.max(0.24, (dist.crustCover ?? 0.48) + (Math.random() - 0.5) * 0.26));
      floorMat.uniforms.uCanyonWidth.value = canyonWidth;
      floorMat.uniforms.uLavaScale.value = 0.68 + Math.random() * 0.72;
      floorMat.uniforms.uLavaCrack.value = 0.70 + Math.random() * 0.75;
      floorMat.uniforms.uLavaSpeed.value = 0.65 + Math.random() * 0.85;
      floorMat.uniforms.uLavaSeed.value.set(Math.random() * 40.0, Math.random() * 40.0);

      colMat.uniforms.uAccent.value.copy(palette.accent);
      colMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      colMat.uniforms.uAshDark.value.copy(ashDark);
      colMat.uniforms.uSmokeCol.value.copy(smokeCol);
      colMat.uniforms.uLavaMid.value.copy(lavaMid);
      colMat.uniforms.uLavaGlow.value = lavaGlow;
      colMat.uniforms.uCanyonWidth.value = canyonWidth;
      colMat.uniforms.uColumnScale.value = (dist.columnScale ?? 1.0) * (0.85 + Math.random() * 0.32);

      embers.material.uniforms.uWarmColor.value.copy(lavaMid).multiplyScalar(0.8);
      embers.material.uniforms.uCoolColor.value.copy(lavaHot).multiplyScalar(0.65);
    },
    update(ctx) {
      sky.position.copy(ctx.camPos);
      skyMat.uniforms.uTime.value = ctx.time;
      skyMat.uniforms.uTravelZ.value = ctx.travelZ;
      skyMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      skyMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      floorMat.uniforms.uTime.value = ctx.time;
      floorMat.uniforms.uTravelZ.value = ctx.travelZ;
      floorMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      floorMat.uniforms.uPortalOpen.value = ctx.portalOpen;
      const ocArr = floorMat.uniforms.uOutcrops.value;
      const colScale = colMat.uniforms.uColumnScale.value;
      for (let i = 0; i < outcropMeta.length; i++) {
        const m = outcropMeta[i];
        const oz = (((m.z + ctx.travelZ + 500.0) % 525.0) + 525.0) % 525.0 - 500.0;
        ocArr[i].set(m.x, oz, m.rad, m.h * colScale);
      }

      colMat.uniforms.uTime.value = ctx.time;
      colMat.uniforms.uTravelZ.value = ctx.travelZ;
      colMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      colMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      embers.material.uniforms.uTime.value = ctx.time;
      embers.material.uniforms.uTravelZ.value = ctx.travelZ;
      embers.material.uniforms.uBoost.value = ctx.boost;
      embers.material.uniforms.uPortalPos.value.copy(ctx.portalPos);
      embers.material.uniforms.uPortalOpen.value = ctx.portalOpen;
    },
  };
}

// ---------------------------------------------------------------------------
// WORLD 10: MIRROR HORIZON / LIGHT GRID (True Planar Obsidian Mirror + Sculpted Architectural Light-Arches & Monoliths)
// ---------------------------------------------------------------------------
function createMirrorGridWorld(NOISE_GLSL, createStreakField) {
  const scene = new Scene();
  const FLOOR_Y = -7.5;

  // 1. Deep Obsidian-Horizon Sci-Fi Sky (mirrored cleanly across the horizon for seamless planar floor reflection)
  const skyGeo = new SphereGeometry(660, 44, 28);
  const skyMat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uSkyZenith: { value: new Color(0.005, 0.008, 0.018) },
      uSkyHorizon: { value: new Color(0.03, 0.09, 0.16) },
      uLightPrimary: { value: new Color(0.18, 0.88, 1.45) },
      uLightAccent: { value: new Color(1.55, 0.78, 0.22) },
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
      uniform vec3 uPortalPos;
      uniform float uPortalOpen;
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform vec3 uLightPrimary;
      uniform vec3 uLightAccent;
      varying vec3 vDir;
      ${NOISE_GLSL}

      float gridHash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }

      void main() {
        vec3 d = normalize(vDir);
        float elev = abs(d.y);
        vec3 col = mix(uSkyHorizon, uSkyZenith, pow(clamp(elev * 2.4, 0.0, 1.0), 0.52));

        // Crisp luminous horizon band + subtle vertical architectural light-curtain haze
        float hBand = exp(-elev * 18.0);
        float curtain = fbm2(vec2(atan(d.x, -d.z) * 5.0, uTime * 0.04));
        col += uLightPrimary * hBand * (0.14 + 0.10 * curtain);
        col += uLightAccent * exp(-elev * 36.0) * 0.08;

        // Sharp crisp starfield in the upper dome & mirrored below for the obsidian floor reflection
        vec3 starDir = vec3(d.x, abs(d.y), d.z);
        vec2 suv = vec2(atan(starDir.x, -starDir.z), asin(clamp(starDir.y, 0.0, 1.0))) * vec2(110.0, 110.0);
        vec2 sc = floor(suv);
        vec2 sf = fract(suv) - 0.5;
        float sh = gridHash(sc);
        if (sh > 0.968) {
          float br = smoothstep(0.24, 0.02, length(sf)) * smoothstep(0.06, 0.28, elev);
          float tw = 0.72 + 0.28 * sin(uTime * 2.2 + sh * 90.0);
          col += mix(vec3(0.85, 0.92, 1.0), uLightPrimary, 0.25) * br * tw * 0.85;
        }

        // Dim lower-hemisphere reflection slightly so the obsidian mirror reads grounded and dark
        if (d.y < 0.0) col *= 0.62;

        if (uPortalOpen > 0.005) {
          float pAlign = max(dot(d, normalize(uPortalPos)), 0.0);
          col += uLightAccent * 0.55 * pow(pAlign, 12.0) * uPortalOpen;
          col += (uLightAccent + vec3(0.5)) * pow(pAlign, 90.0) * 1.4 * uPortalOpen;
        }
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const sky = new Mesh(skyGeo, skyMat);
  sky.renderOrder = 5;
  scene.add(sky);

  // 2. Sculpted 3D Architectural Conduit Frames (anodized dark metal housing + recessed glowing inner light-blade)
  function createArchFrameGeo(segments = 64) {
    const pos = [];
    const nrm = [];
    const emit = [];
    const rIn = 0.962;
    const rOut = 1.0;
    const halfD = 0.024;
    const pushQuad = (a, b, c, d, n, em) => {
      pos.push(...a, ...b, ...c, ...a, ...c, ...d);
      nrm.push(...n, ...n, ...n, ...n, ...n, ...n);
      emit.push(em, em, em, em, em, em);
    };
    for (let i = 0; i < segments; i++) {
      const a0 = (i / segments) * Math.PI * 2;
      const a1 = ((i + 1) / segments) * Math.PI * 2;
      const c0 = Math.cos(a0), s0 = Math.sin(a0);
      const c1 = Math.cos(a1), s1 = Math.sin(a1);
      const cm = Math.cos((a0 + a1) * 0.5), sm = Math.sin((a0 + a1) * 0.5);

      const i0f = [c0 * rIn, s0 * rIn, halfD], i1f = [c1 * rIn, s1 * rIn, halfD];
      const i0b = [c0 * rIn, s0 * rIn, -halfD], i1b = [c1 * rIn, s1 * rIn, -halfD];
      const o0f = [c0 * rOut, s0 * rOut, halfD], o1f = [c1 * rOut, s1 * rOut, halfD];
      const o0b = [c0 * rOut, s0 * rOut, -halfD], o1b = [c1 * rOut, s1 * rOut, -halfD];

      // Front face (facing camera +Z): sleek dark brushed obsidian-titanium casing
      pushQuad(i0f, o0f, o1f, i1f, [0, 0, 1], 0.08);
      // Back face (-Z)
      pushQuad(o0b, i0b, i1b, o1b, [0, 0, -1], 0.0);
      // Outer shell (dark anodized titanium)
      pushQuad(o0f, o0b, o1b, o1f, [cm, sm, 0], 0.0);
      // Inner recessed incandescent light-blade facing the corridor!
      pushQuad(i0b, i0f, i1f, i1b, [-cm, -sm, 0], 1.0);
    }
    const g = new BufferGeometry();
    g.setAttribute("position", new Float32BufferAttribute(pos, 3));
    g.setAttribute("normal", new Float32BufferAttribute(nrm, 3));
    g.setAttribute("aEmit", new Float32BufferAttribute(emit, 1));
    return g;
  }

  const archCount = 34;
      const archGeo = createArchFrameGeo(64);
  const archData = new Float32Array(archCount * 4); // z, radius, phase, spinDir
  const dummy = new Object3D();
  for (let i = 0; i < archCount; i++) {
    archData[i * 4] = -470 + (i / archCount) * 494;
    archData[i * 4 + 1] = 15.5 + (i % 3) * 2.8;
    archData[i * 4 + 2] = i * 0.55;
    archData[i * 4 + 3] = i % 2 === 0 ? 1 : -1;
  }
  archGeo.setAttribute("aArch", new InstancedBufferAttribute(archData, 4));

  function makeArchMat(mirrorSign) {
    return new ShaderMaterial({
      transparent: mirrorSign > 0,
      depthWrite: true,
      side: mirrorSign < 0 ? DoubleSide : 0,
      uniforms: {
        uTime: { value: 0 },
        uTravelZ: { value: 0 },
        uPortalPos: { value: new Vector3(0, 0, -290) },
        uPortalOpen: { value: 0 },
        uSkyHorizon: { value: new Color(0.03, 0.09, 0.16) },
        uLightPrimary: { value: new Color(0.18, 0.88, 1.45) },
        uLightAccent: { value: new Color(1.55, 0.78, 0.22) },
        uMetalCol: { value: new Color(0.04, 0.05, 0.07) },
        uArchMode: { value: 0.0 },
        uArchSpin: { value: 0.12 },
        uArchScale: { value: 1.0 },
        uPulseSpeed: { value: 1.0 },
        uMirrorSign: { value: mirrorSign },
      },
      vertexShader: /* glsl */ `
        attribute float aEmit;
        attribute vec4 aArch;
        uniform float uTime;
        uniform float uTravelZ;
        uniform vec3 uPortalPos;
        uniform float uArchMode;
        uniform float uArchSpin;
        uniform float uArchScale;
        uniform float uMirrorSign;
        varying vec3 vWorldPos;
        varying vec3 vNormal;
        varying float vEmit;
        varying float vMix;
        varying float vArc;
        varying float vZ;

        // Morph unit circle point into circular halo (0), rectangular portal gate (1), octagonal vault (2), or wide monolith arch (3)
        vec2 shapeArch(vec2 p, float mode) {
          float r = length(p);
          vec2 dir = p / max(r, 0.0001);
          float ang = atan(dir.y, dir.x);
          if (mode < 0.5) {
            return p;
          } else if (mode < 1.5) {
            float sq = 1.0 / max(abs(dir.x), abs(dir.y));
            return dir * r * mix(1.0, sq * 0.92, 0.92) * vec2(1.18, 0.96);
          } else if (mode < 2.5) {
            float seg = 6.2831853 / 8.0;
            float a = mod(ang + seg * 0.5, seg) - seg * 0.5;
            float octR = cos(seg * 0.5) / max(cos(a), 0.1);
            return dir * r * octR * 1.02;
          } else {
            float sq = 1.0 / max(abs(dir.x), abs(dir.y));
            return dir * r * mix(1.0, sq * 0.90, 0.88) * vec2(1.42, 0.86);
          }
        }

        void main() {
          float z = mod(aArch.x + uTravelZ * 1.05 + 470.0, 494.0) - 470.0;
          float tLine = clamp(-z / max(-uPortalPos.z, 40.0), 0.0, 1.0);
          vec2 centerXY = mix(vec2(cameraPosition.x, 0.5), vec2(uPortalPos.x, 0.5), tLine);

          float a = uTime * uArchSpin * aArch.w + (uArchMode < 0.5 ? aArch.z : 0.0);
          float c = cos(a), s = sin(a);
          vec2 shaped = shapeArch(position.xy, uArchMode);
          vec2 rotXY = mat2(c, -s, s, c) * shaped;
          float rad = aArch.y * uArchScale;
          vec3 lp = vec3(rotXY * rad, position.z * rad * 0.85);
          vec3 n = normalize(vec3(mat2(c, -s, s, c) * normal.xy, normal.z));

          vec3 wp = vec3(centerXY, z) + lp;
          if (uMirrorSign < 0.0) {
            wp.y = ${(FLOOR_Y * 2.0).toFixed(1)} - wp.y;
            n.y = -n.y;
          }

          vWorldPos = wp;
          vNormal = n;
          vEmit = aEmit;
          vMix = 0.5 + 0.5 * sin(aArch.z * 1.4 + uTime * 0.65);
          vArc = atan(position.y, position.x);
          vZ = z;
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uTravelZ;
        uniform vec3 uPortalPos;
        uniform float uPortalOpen;
        uniform vec3 uSkyHorizon;
        uniform vec3 uLightPrimary;
        uniform vec3 uLightAccent;
        uniform vec3 uMetalCol;
        uniform float uPulseSpeed;
        uniform float uMirrorSign;
        varying vec3 vWorldPos;
        varying vec3 vNormal;
        varying float vEmit;
        varying float vMix;
        varying float vArc;
        varying float vZ;

        void main() {
          // Clean planar clip at the obsidian mirror floor (y = -7.5)
          if (uMirrorSign > 0.0 && vWorldPos.y < ${FLOOR_Y.toFixed(1)}) discard;
          if (uMirrorSign < 0.0 && vWorldPos.y > ${FLOOR_Y.toFixed(1)}) discard;

          float farAlpha = smoothstep(-468.0, -355.0, vZ);
          if (farAlpha < 0.005) discard;

          vec3 N = normalize(vNormal);
          vec3 V = normalize(cameraPosition - vWorldPos);
          float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.2);

          // Traveling architectural pulse wave racing down the corridor
          float wave = 0.55 + 0.45 * sin((vZ - uTravelZ * 0.35) * 0.055 - uTime * 2.8 * uPulseSpeed);
          vec3 lightCol = mix(uLightPrimary, uLightAccent, vMix * 0.65 + wave * 0.35);

          // Segmented architectural light-blade accents along the inner frame
          float seg = 0.62 + 0.38 * smoothstep(0.12, 0.36, abs(sin(vArc * 4.0)));

          // Brushed dark titanium-obsidian casing catching grazing reflections + bright recessed inner light-blade
          vec3 metal = uMetalCol * (0.45 + 0.55 * max(N.y * 0.5 + 0.5, 0.0))
            + uSkyHorizon * (0.35 * fresnel)
            + lightCol * (0.16 * fresnel + 0.14 * max(dot(N, normalize(vec3(0.0, 0.4, 1.0))), 0.0));

          // Ground-contact shadow darkening right where the arch enters the obsidian mirror
          float hFloor = abs(vWorldPos.y - ${FLOOR_Y.toFixed(1)});
          float contact = smoothstep(0.0, 1.4, hFloor) * 0.65 + 0.35;

          vec3 col = mix(metal * contact, lightCol * (1.28 * seg), smoothstep(0.35, 0.9, vEmit));
          if (vEmit > 0.05 && vEmit < 0.5) {
            // Subtle architectural rim bevel glow along the front casing edge
            col += lightCol * (0.18 + 0.25 * fresnel) * seg;
          }

          // Local point-light illumination on arches right next to the portal
          if (uPortalOpen > 0.01) {
            vec3 pPos = uPortalPos;
            if (uMirrorSign < 0.0) pPos.y = ${(FLOOR_Y * 2.0).toFixed(1)} - pPos.y;
            vec3 toP = pPos - vWorldPos;
            float pDist = length(toP);
            vec3 pDir = toP / max(pDist, 0.001);
            float pLit = max(dot(N, pDir), 0.0);
            float pSpec = pow(max(dot(N, normalize(pDir + V)), 0.0), 32.0) * step(0.0, dot(N, pDir));
            float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0014);
            col += uLightAccent * (pLit * 1.45 + pSpec * 1.85) * pAtten * uPortalOpen;
          }

          if (uMirrorSign < 0.0) {
            // Attenuate reflected arches gently with distance below the mirror plane
            col *= exp(-hFloor * 0.022) * 0.78;
          }

          float dist = length(vWorldPos.xz - cameraPosition.xz);
          float fog = smoothstep(145.0, 465.0, dist);
          col = mix(col, uSkyHorizon * (uMirrorSign < 0.0 ? 0.62 : 1.0), fog);
          gl_FragColor = vec4(col, uMirrorSign > 0.0 ? farAlpha : 1.0);
        }
      `,
    });
  }

  const archMat = makeArchMat(1.0);
  const archMesh = new InstancedMesh(archGeo, archMat, archCount);
  archMesh.frustumCulled = false;
  archMesh.renderOrder = 3;

  for (let i = 0; i < archCount; i++) {
    dummy.position.set(0, 0, 0);
    dummy.updateMatrix();
    archMesh.setMatrixAt(i, dummy.matrix);
  }
  scene.add(archMesh);

  // 3. Flanking Architectural Light-Monoliths standing across the outer mirror plain (with 1:1 planar reflections!)
  const pylonGeo = new BoxGeometry(1, 1, 1);
  pylonGeo.translate(0, 0.5, 0);
  const pylonCount = 44;
  const pData = new Float32Array(pylonCount * 4); // x, z, width, height
  const pSeed = new Float32Array(pylonCount * 2); // depth, seed
  for (let i = 0; i < pylonCount; i++) {
    const side = i % 2 === 0 ? 1 : -1;
    pData[i * 4] = side * (26.0 + Math.pow(Math.random(), 0.85) * 90.0);
    pData[i * 4 + 1] = -475 + (i / pylonCount) * 498 + (Math.random() - 0.5) * 14.0;
    pData[i * 4 + 2] = 1.6 + Math.random() * 4.2;
    pData[i * 4 + 3] = 16.0 + Math.random() * 42.0;
    pSeed[i * 2] = 1.8 + Math.random() * 4.5;
    pSeed[i * 2 + 1] = Math.random() * 100.0;
  }
  pylonGeo.setAttribute("aPylon", new InstancedBufferAttribute(pData, 4));
  pylonGeo.setAttribute("aPSeed", new InstancedBufferAttribute(pSeed, 2));

  function makePylonMat(mirrorSign) {
    return new ShaderMaterial({
      transparent: mirrorSign > 0,
      depthWrite: true,
      side: mirrorSign < 0 ? DoubleSide : 0,
      uniforms: {
        uTime: { value: 0 },
        uTravelZ: { value: 0 },
        uPortalPos: { value: new Vector3(0, 0, -290) },
        uPortalOpen: { value: 0 },
        uSkyHorizon: { value: new Color(0.03, 0.09, 0.16) },
        uLightPrimary: { value: new Color(0.18, 0.88, 1.45) },
        uLightAccent: { value: new Color(1.55, 0.78, 0.22) },
        uMetalCol: { value: new Color(0.04, 0.05, 0.07) },
        uMirrorSign: { value: mirrorSign },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aPylon;
        attribute vec2 aPSeed;
        uniform float uTravelZ;
        uniform float uMirrorSign;
        varying vec3 vWorldPos;
        varying vec3 vLocalUV;
        varying vec3 vNormal;
        varying float vSeed;
        varying float vZ;

        void main() {
          float z = mod(aPylon.y + uTravelZ + 475.0, 498.0) - 475.0;
          vec3 lp = vec3(position.x * aPylon.z, position.y * aPylon.w, position.z * aPSeed.x);
          vec3 wp = vec3(aPylon.x, ${FLOOR_Y.toFixed(1)}, z) + lp;
          vec3 n = normal;
          if (uMirrorSign < 0.0) {
            wp.y = ${(FLOOR_Y * 2.0).toFixed(1)} - wp.y;
            n.y = -n.y;
          }
          vWorldPos = wp;
          vLocalUV = position;
          vNormal = n;
          vSeed = aPSeed.y;
          vZ = z;
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform vec3 uPortalPos;
        uniform float uPortalOpen;
        uniform vec3 uSkyHorizon;
        uniform vec3 uLightPrimary;
        uniform vec3 uLightAccent;
        uniform vec3 uMetalCol;
        uniform float uMirrorSign;
        varying vec3 vWorldPos;
        varying vec3 vLocalUV;
        varying vec3 vNormal;
        varying float vSeed;
        varying float vZ;

        void main() {
          float farAlpha = smoothstep(-472.0, -370.0, vZ);
          if (farAlpha < 0.005) discard;

          vec3 N = normalize(vNormal);
          vec3 V = normalize(cameraPosition - vWorldPos);
          float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.2);

          // Recessed vertical architectural light-slit facing the central corridor
          float faceCorridor = step(0.5, abs(N.x)) * step(0.0, -N.x * sign(vWorldPos.x));
          float slitX = smoothstep(0.16, 0.04, abs(vLocalUV.z));
          float slitY = smoothstep(0.06, 0.14, vLocalUV.y) * smoothstep(0.95, 0.86, vLocalUV.y);
          float slit = faceCorridor * slitX * slitY;
          float topCap = smoothstep(0.965, 0.995, vLocalUV.y) * (1.0 - step(0.5, abs(N.y)));

          vec3 lightCol = mix(uLightPrimary, uLightAccent, step(55.0, vSeed));
          float pulse = 0.72 + 0.28 * sin(uTime * 1.4 + vSeed);

          vec3 col = uMetalCol * (0.45 + 0.55 * max(N.y * 0.5 + 0.5, 0.0))
            + uSkyHorizon * (0.30 * fresnel)
            + lightCol * (slit * 1.25 + topCap * 0.75) * pulse;

          // Local point-light illumination on flanking monoliths near the portal
          if (uPortalOpen > 0.01) {
            vec3 pPos = uPortalPos;
            if (uMirrorSign < 0.0) pPos.y = ${(FLOOR_Y * 2.0).toFixed(1)} - pPos.y;
            vec3 toP = pPos - vWorldPos;
            float pDist = length(toP);
            vec3 pDir = toP / max(pDist, 0.001);
            float pLit = max(dot(N, pDir), 0.0);
            float pSpec = pow(max(dot(N, normalize(pDir + V)), 0.0), 28.0) * step(0.0, dot(N, pDir));
            float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0014);
            col += uLightAccent * (pLit * 1.35 + pSpec * 1.65) * pAtten * uPortalOpen;
          }

          float hFloor = abs(vWorldPos.y - ${FLOOR_Y.toFixed(1)});
          if (uMirrorSign < 0.0) {
            col *= exp(-hFloor * 0.025) * 0.72;
          }

          float dist = length(vWorldPos.xz - cameraPosition.xz);
          float fog = smoothstep(145.0, 465.0, dist);
          col = mix(col, uSkyHorizon * (uMirrorSign < 0.0 ? 0.62 : 1.0), fog);
          gl_FragColor = vec4(col, uMirrorSign > 0.0 ? farAlpha : 1.0);
        }
      `,
    });
  }

  const pylonMat = makePylonMat(1.0);
  const pylonMesh = new InstancedMesh(pylonGeo, pylonMat, pylonCount);
  pylonMesh.frustumCulled = false;
  pylonMesh.renderOrder = 3;

  for (let i = 0; i < pylonCount; i++) {
    dummy.position.set(0, 0, 0);
    dummy.updateMatrix();
    pylonMesh.setMatrixAt(i, dummy.matrix);
  }
  scene.add(pylonMesh);

  // 4. Full-Scene Planar Reflection Floor with Variable PBR Roughness (reflects arches, monoliths, streaks, sky & full portal!)
  const rtRefl = new WebGLRenderTarget(640, 400, {
    type: HalfFloatType,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: true,
    stencilBuffer: false,
  });
  const rtNextRefl = new WebGLRenderTarget(640, 400, {
    type: HalfFloatType,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: true,
    stencilBuffer: false,
  });
  const reflCamera = new PerspectiveCamera(62, 16 / 9, 0.25, 1600);
  const reflFwd = new Vector3();
  const reflUp = new Vector3();
  const reflTarget = new Vector3();
  const reflProj = new Vector3();
  const prevClearCol = new Color();

  const floorGeo = new PlaneGeometry(940, 640, 4, 4);
  floorGeo.rotateX(-Math.PI / 2);
  const floorMat = new ShaderMaterial({
    transparent: false,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uTravelZ: { value: 0 },
      uPortalPos: { value: new Vector3(0, 0, -290) },
      uPortalOpen: { value: 0 },
      uSkyHorizon: { value: new Color(0.03, 0.09, 0.16) },
      uFloorTint: { value: new Color(0.008, 0.014, 0.024) },
      uLightPrimary: { value: new Color(0.18, 0.88, 1.45) },
      uLightAccent: { value: new Color(1.55, 0.78, 0.22) },
      uGridScale: { value: 1.0 },
      uPulseSpeed: { value: 1.0 },
      uFloorRough: { value: 0.12 },
      uReflMap: { value: rtRefl.texture },
      uReflVP: { value: new Matrix4() },
      uHasRefl: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() {
        vec3 p = position;
        p.z -= 290.0;
        p.y = ${FLOOR_Y.toFixed(1)};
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
      uniform vec3 uSkyHorizon;
      uniform vec3 uFloorTint;
      uniform vec3 uLightPrimary;
      uniform vec3 uLightAccent;
      uniform float uGridScale;
      uniform float uPulseSpeed;
      uniform float uFloorRough;
      uniform sampler2D uReflMap;
      uniform mat4 uReflVP;
      uniform float uHasRefl;
      varying vec3 vWorldPos;
      ${NOISE_GLSL}

      // Crisp screen-space anti-aliased architectural floor tile seams
      float aaGrid(vec2 coord, float width) {
        vec2 grid = abs(fract(coord - 0.5) - 0.5) / max(fwidth(coord), vec2(0.0005));
        float line = min(grid.x, grid.y);
        return 1.0 - min(line / width, 1.0);
      }

      float floorHash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }

      void main() {
        vec2 wuv = vec2(vWorldPos.x, vWorldPos.z - uTravelZ);
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 N = vec3(0.0, 1.0, 0.0);
        float ndv = max(dot(N, V), 0.0);
        float fresnel = 0.08 + 0.92 * pow(1.0 - ndv, 3.4);

        // Per-tile architectural stone/glass micro-roughness & brushed grain
        vec2 tileId = floor(wuv * 0.08 * uGridScale);
        float tileVar = floorHash(tileId);
        float microGrain = fbm2(wuv * vec2(0.28, 0.14));
        float microSheen = microGrain * 0.45 + tileVar * 0.55;
        float effRough = clamp(uFloorRough * (0.68 + 0.64 * microSheen), 0.0, 1.0);

        // Crisp dual-scale recessed architectural grid seams + traveling energy pulse
        float major = aaGrid(wuv * 0.08 * uGridScale, 1.15);
        float minor = aaGrid(wuv * 0.32 * uGridScale, 0.75) * 0.22;
        float dist = length(vWorldPos.xz - cameraPosition.xz);
        float gridFade = 1.0 - smoothstep(115.0, 440.0, dist);
        float pulseWave = pow(0.5 + 0.5 * sin((vWorldPos.z - uTravelZ * 0.35) * 0.055 - uTime * 2.8 * uPulseSpeed), 3.0);

        // Sample full-scene planar reflection with variable glossy anisotropic roughness blur
        vec3 reflCol = uSkyHorizon * 0.35;
        if (uHasRefl > 0.5) {
          vec4 rClip = uReflVP * vec4(vWorldPos.x, ${FLOOR_Y.toFixed(1)}, vWorldPos.z, 1.0);
          if (rClip.w > 0.001) {
            vec2 rUv = (rClip.xy / rClip.w) * 0.5 + 0.5;
            // Subtle micro-ripple distortion on rougher stone/brushed-metal tiles
            float jitter = (fbm2(wuv * 0.85) - 0.5) * effRough * 0.012;
            vec2 baseUv = clamp(rUv + vec2(jitter, jitter * 0.5), 0.002, 0.998);
            if (effRough < 0.05) {
              reflCol = texture2D(uReflMap, baseUv).rgb;
            } else {
              // 7-tap vertical-anisotropic glossy reflection blur (authentic rough-floor stretching!)
              float rx = effRough * effRough * 0.018;
              float ry = effRough * effRough * 0.048;
              float dither = (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) * 0.35;
              vec3 acc = texture2D(uReflMap, baseUv).rgb * 0.24;
              acc += texture2D(uReflMap, clamp(baseUv + vec2( rx * (0.6 + dither),  ry * (0.45 + dither)), 0.002, 0.998)).rgb * 0.16;
              acc += texture2D(uReflMap, clamp(baseUv + vec2(-rx * (0.6 - dither), -ry * (0.45 - dither)), 0.002, 0.998)).rgb * 0.16;
              acc += texture2D(uReflMap, clamp(baseUv + vec2( rx * (1.15 - dither), -ry * (0.95 + dither)), 0.002, 0.998)).rgb * 0.13;
              acc += texture2D(uReflMap, clamp(baseUv + vec2(-rx * (1.15 + dither),  ry * (0.95 - dither)), 0.002, 0.998)).rgb * 0.13;
              acc += texture2D(uReflMap, clamp(baseUv + vec2(0.0,  ry * (1.65 + dither)), 0.002, 0.998)).rgb * 0.09;
              acc += texture2D(uReflMap, clamp(baseUv + vec2(0.0, -ry * (1.65 - dither)), 0.002, 0.998)).rgb * 0.09;
              reflCol = acc;
            }
          }
        }

        // Base smoked-obsidian / brushed-slate floor albedo blended with glossy planar reflection via Fresnel & roughness
        vec3 baseCol = uFloorTint * (0.65 + 0.55 * microSheen) + uSkyHorizon * (0.08 * fresnel);
        float reflStrength = mix(0.86, 0.42, effRough) * mix(0.42, 1.0, fresnel);
        vec3 col = mix(baseCol, reflCol * 0.88, reflStrength);

        // Glowing optical circuit veins inside major & minor seams
        vec3 gridCol = mix(uLightPrimary * 0.42, uLightAccent * 0.85, pulseWave * 0.65);
        col += gridCol * (major * (0.48 + 0.55 * pulseWave) + minor * 0.38) * gridFade;

        // Sleek twin optical guide-rails framing the flight corridor
        float tLine = clamp(-vWorldPos.z / max(-uPortalPos.z, 40.0), 0.0, 1.0);
        float cx = mix(cameraPosition.x, uPortalPos.x, tLine);
        float dxRail = abs(abs(vWorldPos.x - cx) - 7.8);
        float railCore = exp(-dxRail * 4.5);
        float railHalo = exp(-dxRail * 0.85) * 0.22;
        col += (uLightAccent * railCore * 0.95 + uLightPrimary * railHalo) * gridFade;

        // Local point-light pool + roughness-driven specular highlight on the floor right underneath the portal
        vec3 toP = uPortalPos - vWorldPos;
        float pDist = length(toP);
        vec3 L = toP / max(pDist, 0.001);
        float pAtten = 1.0 / (1.0 + pDist * pDist * 0.0012);
        float pNdl = max(dot(N, L), 0.0);
        float specPow = mix(64.0, 8.0, effRough);
        float spec = pow(max(dot(N, normalize(L + V)), 0.0), specPow);
        col += uLightAccent * (pNdl * 0.95 * pAtten + spec * mix(0.65, 0.32, effRough) * (0.25 + 1.45 * pAtten)) * uPortalOpen;

        float fog = smoothstep(145.0, 495.0, dist);
        col = mix(col, uSkyHorizon, fog);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const floorMesh = new Mesh(floorGeo, floorMat);
  floorMesh.renderOrder = 2;
  scene.add(floorMesh);

  // 5. Crisp High-Speed Optical Data Streaks
  const streaks = createStreakField({
    count: 240,
    rMin: 4.5,
    rMax: 24,
    baseLength: 5.8,
    baseWidth: 0.095,
    goldRatio: 0.55,
    speedScale: 1.45,
  });
  streaks.mesh.renderOrder = 4;
  scene.add(streaks.mesh);

  return {
    name: "grid",
    label: "Mirror Light Grid",
    scene,
    applyVariation({ palette, dist, seed }) {
      const rnd = seed != null;
      const skyZenith = dist.skyZenith ? new Color(...dist.skyZenith) : new Color(0.005, 0.008, 0.018);
      const skyHorizon = dist.skyHorizon ? new Color(...dist.skyHorizon) : new Color(0.03, 0.09, 0.16);
      const lightPrimary = dist.lightPrimary ? new Color(...dist.lightPrimary) : palette.secondary.clone();
      const lightAccent = dist.lightAccent ? new Color(...dist.lightAccent) : palette.accent.clone();
      const metalCol = dist.metalCol ? new Color(...dist.metalCol) : new Color(0.04, 0.05, 0.07);
      const floorTint = dist.floorTint ? new Color(...dist.floorTint) : new Color(0.008, 0.014, 0.024);

      const archMode = rnd ? Math.floor(Math.random() * 4) : (dist.archMode !== undefined ? dist.archMode : Math.floor(Math.random() * 4));
      const archSpin = (dist.archSpin ?? 0.12) * (0.7 + Math.random() * 0.6);
      const archScale = 0.88 + Math.random() * 0.26;
      const gridScale = (dist.gridScale ?? 1.0) * (0.82 + Math.random() * 0.36);
      const pulseSpeed = (dist.pulseSpeed ?? 1.0) * (0.78 + Math.random() * 0.45);

      skyMat.uniforms.uSkyZenith.value.copy(skyZenith);
      skyMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      skyMat.uniforms.uLightPrimary.value.copy(lightPrimary);
      skyMat.uniforms.uLightAccent.value.copy(lightAccent);

      floorMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      floorMat.uniforms.uFloorTint.value.copy(floorTint);
      floorMat.uniforms.uLightPrimary.value.copy(lightPrimary);
      floorMat.uniforms.uLightAccent.value.copy(lightAccent);
      floorMat.uniforms.uGridScale.value = gridScale;
      floorMat.uniforms.uPulseSpeed.value = pulseSpeed;
      const baseRough = dist.floorRough ?? 0.22;
      // Randomize floor roughness smoothly between liquid mirror (0.02) and satin/brushed stone (0.82)
      floorMat.uniforms.uFloorRough.value = Math.max(0.02, Math.min(0.84, baseRough * (0.45 + Math.random() * 1.15) + (Math.random() - 0.5) * 0.12));

      archMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      archMat.uniforms.uLightPrimary.value.copy(lightPrimary);
      archMat.uniforms.uLightAccent.value.copy(lightAccent);
      archMat.uniforms.uMetalCol.value.copy(metalCol);
      archMat.uniforms.uArchMode.value = archMode;
      archMat.uniforms.uArchSpin.value = archSpin;
      archMat.uniforms.uArchScale.value = archScale;
      archMat.uniforms.uPulseSpeed.value = pulseSpeed;

      pylonMat.uniforms.uSkyHorizon.value.copy(skyHorizon);
      pylonMat.uniforms.uLightPrimary.value.copy(lightPrimary);
      pylonMat.uniforms.uLightAccent.value.copy(lightAccent);
      pylonMat.uniforms.uMetalCol.value.copy(metalCol);

      streaks.material.uniforms.uWarmColor.value.copy(lightAccent).multiplyScalar(0.8);
      streaks.material.uniforms.uCoolColor.value.copy(lightPrimary).multiplyScalar(0.8);
    },
    update(ctx) {
      sky.position.copy(ctx.camPos);
      skyMat.uniforms.uTime.value = ctx.time;
      skyMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      skyMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      floorMat.uniforms.uTime.value = ctx.time;
      floorMat.uniforms.uTravelZ.value = ctx.travelZ;
      floorMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      floorMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      archMat.uniforms.uTime.value = ctx.time;
      archMat.uniforms.uTravelZ.value = ctx.travelZ;
      archMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      archMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      pylonMat.uniforms.uTime.value = ctx.time;
      pylonMat.uniforms.uTravelZ.value = ctx.travelZ;
      pylonMat.uniforms.uPortalPos.value.copy(ctx.portalPos);
      pylonMat.uniforms.uPortalOpen.value = ctx.portalOpen;

      streaks.material.uniforms.uTime.value = ctx.time;
      streaks.material.uniforms.uTravelZ.value = ctx.travelZ;
      streaks.material.uniforms.uBoost.value = ctx.boost;
      streaks.material.uniforms.uPortalPos.value.copy(ctx.portalPos);
      streaks.material.uniforms.uPortalOpen.value = ctx.portalOpen;

      // Render half-res full-scene planar reflection (sky, arches, monoliths, streaks & full portal!)
      // Skip during portal preview (ctx.isPreview) so dual-scene frames never render nested reflection passes
      if (!ctx.isPreview && ctx.renderer && ctx.camera) {
        const renderer = ctx.renderer;
        const cam = ctx.camera;
        const rw = Math.max(240, Math.round(renderer.domElement.width * 0.5));
        const rh = Math.max(150, Math.round(renderer.domElement.height * 0.5));
        if (rtRefl.width !== rw || rtRefl.height !== rh) {
          rtRefl.setSize(rw, rh);
          rtNextRefl.setSize(rw, rh);
        }

        reflCamera.fov = cam.fov;
        reflCamera.aspect = cam.aspect;
        reflCamera.near = cam.near;
        reflCamera.far = cam.far;
        reflCamera.updateProjectionMatrix();

        reflFwd.set(0, 0, -1).applyQuaternion(cam.quaternion);
        reflUp.set(0, 1, 0).applyQuaternion(cam.quaternion);
        reflCamera.position.set(cam.position.x, 2.0 * FLOOR_Y - cam.position.y, cam.position.z);
        reflFwd.y = -reflFwd.y;
        reflUp.set(-reflUp.x, reflUp.y, -reflUp.z);
        reflCamera.up.copy(reflUp);
        reflTarget.copy(reflCamera.position).add(reflFwd);
        reflCamera.lookAt(reflTarget);
        reflCamera.updateMatrixWorld(true);
        floorMat.uniforms.uReflVP.value.multiplyMatrices(reflCamera.projectionMatrix, reflCamera.matrixWorldInverse);

        const prevTarget = renderer.getRenderTarget();
        const prevScissor = renderer.getScissorTest();
        renderer.getClearColor(prevClearCol);
        const prevClearAlpha = renderer.getClearAlpha();

        // Optically accurate through-portal reflection: render nxtWorld.scene from reflCamera (scissored to portal box; skipped when too far or past bottom of screen)
        let reflNextTex = null;
        if (ctx.nextScene && ctx.portalOpen > 0.01 && ctx.portalSystem && -ctx.portalPos.z < 120.0 && -ctx.portalPos.z > 24.0) {
          const p = ctx.portalPos;
          const rad = 24.5;
          let minX = 1, maxX = -1, minY = 1, maxY = -1;
          const useScissor = (-p.z > 20.0);
          if (useScissor) {
            for (let cx = -1; cx <= 1; cx += 2) {
              for (let cy = -1; cy <= 1; cy += 2) {
                reflProj.set(p.x + cx * rad, p.y + cy * rad, p.z).project(reflCamera);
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

        // Keep sky centered on reflCamera during reflection pass so horizon & stars reflect accurately
        sky.position.copy(reflCamera.position);
        floorMesh.visible = false;
        if (ctx.portalSystem) {
          ctx.portalSystem.setReflPass(true, reflNextTex, rw, rh, FLOOR_Y);
        }

        renderer.setScissorTest(false);
        renderer.setRenderTarget(rtRefl);
        renderer.setClearColor(0x000000, 1.0);
        renderer.clear(true, true, false);
        renderer.render(scene, reflCamera);

        renderer.setRenderTarget(prevTarget);
        renderer.setScissorTest(prevScissor);
        renderer.setClearColor(prevClearCol, prevClearAlpha);

        sky.position.copy(ctx.camPos);
        floorMesh.visible = true;
        if (ctx.portalSystem) ctx.portalSystem.setReflPass(false);
        floorMat.uniforms.uHasRefl.value = 1.0;
      } else {
        floorMat.uniforms.uHasRefl.value = 0.0;
      }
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
    createMirrorGridWorld(NOISE_GLSL, createStreakField),
  ];
}
