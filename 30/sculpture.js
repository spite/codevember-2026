// Materials for the eroding sculpture and the studio cyc.
import { BackSide, Color, Matrix3, Matrix4, MeshBasicMaterial, Vector2, Vector3, Vector4 } from "three";
import { PipelineMaterial } from "modules/pipeline/PipelineMaterial.js";
import { burnFieldGLSL, colorLayersGLSL, confettiGLSL } from "./burnField.js";

const FLOOR_Y = -1.06;

// Finish per material: veins, the dry crust ahead of the front (dryMetal is the metalness it keeps) and the ash powder.
const PALETTES = {
  alabaster: {
    base: "#ddd7cc",
    vein: "#b8afa2",
    roughness: 0.36,
    metalness: 0.0,
    veinRoughness: 0.48,
    veinMetalness: 0.0,
    roughVar: 0.35,
    specular: 1.0,
    ash: "#d6d0c5",
    dry: "#e4ded3",
    dryRoughness: 0.86,
    dryMetal: 0.0,
    drySpecular: 0.6,
  },
  obsidian: {
    base: "#17181b",
    vein: "#2a2b2f",
    roughness: 0.06,
    metalness: 0.0,
    veinRoughness: 0.2,
    veinMetalness: 0.0,
    roughVar: 0.8,
    specular: 1.3,
    ash: "#727378",
    dry: "#2c2d32",
    dryRoughness: 0.46,
    dryMetal: 0.0,
    drySpecular: 0.9,
  },
  terracotta: {
    base: "#b56345",
    vein: "#8a422b",
    roughness: 0.74,
    metalness: 0.0,
    veinRoughness: 0.86,
    veinMetalness: 0.0,
    roughVar: 0.15,
    specular: 0.8,
    ash: "#c99a78",
    dry: "#c98a60",
    dryRoughness: 0.9,
    dryMetal: 0.0,
    drySpecular: 0.55,
  },
  bronze: {
    base: "#9a7c52",
    vein: "#55493a",
    roughness: 0.3,
    metalness: 0.95,
    veinRoughness: 0.58,
    veinMetalness: 0.45,
    roughVar: 0.5,
    specular: 1.0,
    ash: "#5a4c3c",
    dry: "#4f4534",
    dryRoughness: 0.64,
    dryMetal: 0.4,
    drySpecular: 0.7,
  },
  porcelain: {
    base: "#ebe8e2",
    vein: "#dce1e4",
    roughness: 0.09,
    metalness: 0.0,
    veinRoughness: 0.13,
    veinMetalness: 0.0,
    roughVar: 0.6,
    specular: 1.15,
    ash: "#dedcd7",
    dry: "#e2dfd8",
    dryRoughness: 0.8,
    dryMetal: 0.0,
    drySpecular: 0.6,
  },
  basalt: {
    base: "#46494e",
    vein: "#2b2e33",
    roughness: 0.74,
    metalness: 0.0,
    veinRoughness: 0.86,
    veinMetalness: 0.0,
    roughVar: 0.2,
    specular: 0.9,
    ash: "#8e8c88",
    dry: "#6c6b68",
    dryRoughness: 0.9,
    dryMetal: 0.0,
    drySpecular: 0.55,
  },
};

const PALETTE_NAMES = Object.keys(PALETTES);

// Confetti sets (sRGB), stepped through in order inside the piece; "*" marks metallic foil.
const CONFETTI_PALETTES = {
  fiesta: ["#df3b74", "#f08a2a", "#f2c33e", "#25a38c", "#2e60c4", "#efe8da"],
  candy: ["#ee7fa6", "#62c7a8", "#f5d65e", "#9b84d8", "#f59a6b", "#6fb3e6"],
  marigold: ["#f2981d", "#cf2f7c", "#6a3f9e", "#98c13d", "#19a3b2", "#de3a2c"],
  riso: ["#ff5c8c", "#1f63c6", "#ffd03b", "#00a27a", "#ff7a3e", "#f1ebe1"],
  bauhaus: ["#d42a2f", "#f3bf18", "#1d4ea1", "#efebe2", "#232326", "#e0662a"],
  foil: ["*#e0b55e", "#f0e9dc", "*#d9927f", "#b2263a", "*#cfd4da", "#1f3b73"],
};
const CONFETTI_NAMES = Object.keys(CONFETTI_PALETTES);
// Shared by the sculpture and the grains, so both always show the same set.
const confettiUniform = { value: Array.from({ length: 6 }, () => new Vector4()) };
let confettiShown = "";
const _confettiColor = new Color();
function setConfettiPalette(name) {
  if (name === confettiShown || !CONFETTI_PALETTES[name]) return;
  confettiShown = name;
  CONFETTI_PALETTES[name].forEach((hex, i) => {
    const foil = hex.startsWith("*");
    _confettiColor.set(foil ? hex.slice(1) : hex);
    confettiUniform.value[i].set(_confettiColor.r, _confettiColor.g, _confettiColor.b, foil ? 1 : 0);
  });
}
setConfettiPalette(CONFETTI_NAMES[0]);

// The live solid, shared by the sculpture's march and the grains (ash.js); its uniforms come from fieldUniforms().
const sculptureFieldGLSL = /* glsl */ `
uniform highp sampler3D tVolume;
uniform highp sampler3D tOrigHi;
uniform highp sampler3D tNear;
uniform vec3 uBoxMin;
uniform vec4 uVolDims;
uniform vec4 uChip;
uniform float uOutside;
uniform float uSeedOffset;
vec3 hiUvw(vec3 p) {
  return ((p - uBoxMin) / uVolDims.w * (uVolDims.y - 1.0) + 0.5) / uVolDims.y;
}
vec3 loUvw(vec3 p) {
  return ((p - uBoxMin) / uVolDims.w * (uVolDims.x - 1.0) + 0.5) / uVolDims.x;
}

// The two jittered points nearest q (in its 2x2x2 block of cells): their offsets from q and their hashes.
void chipCells(vec3 q, out vec3 r1, out vec3 r2, out float h1, out float h2) {
  vec3 b = floor(q - 0.5);
  float d1 = 8.0, d2 = 8.0;
  r1 = vec3(0.0);
  r2 = vec3(0.0);
  h1 = 0.0;
  h2 = 0.0;
  for (int i = 0; i < 8; i++) {
    vec3 c = b + vec3(float(i & 1), float((i >> 1) & 1), float(i >> 2));
    // A cheap hash: these run per march sample.
    uvec3 u = uvec3(ivec3(c)) * uvec3(1597334673u, 3812015801u, 2798796415u);
    uint n = (u.x ^ u.y ^ u.z) * 1597334673u;
    vec3 hc = vec3(uvec3(n, n * 16807u, n * 48271u) >> 8u) * (1.0 / 16777216.0);
    vec3 r = c + 0.1 + 0.8 * hc - q;
    float d = dot(r, r);
    float h = fract(hc.x * 7.31 + hc.y * 3.17);
    if (d < d1) {
      d2 = d1;
      r2 = r1;
      h2 = h1;
      d1 = d;
      r1 = r;
      h1 = h;
    } else if (d < d2) {
      d2 = d;
      r2 = r;
      h2 = h;
    }
  }
}

// The live solid: the untouched shape with the coarse erosion carved into it chip by chip. Each chip (a cell
// round a jittered point) breaks out whole once the erosion passes its own threshold, to a scooped floor, so
// broken faces meet the intact surface and each other in steps. info: original SDF, depth carved, coarse live SDF.
float sculptureField(vec3 p, out vec3 info, out vec3 chipGrad, out vec3 wallN) {
  float o = texture(tOrigHi, hiUvw(p)).r;
  chipGrad = vec3(0.0);
  wallN = vec3(0.0);
  // Outside the untouched shape the carving can only add distance: no need to look it up.
  if (o > uOutside) {
    info = vec3(o, 0.0, o);
    return o;
  }
  // Far from the erosion (its reach dilated past a chip) nothing is carved either.
  if (texture(tNear, loUvw(p)).r == 0.0) {
    info = vec3(o, 0.0, o);
    return o;
  }
  vec4 v = texture(tVolume, loUvw(p));
  float g = v.r - v.a - uChip.z;
  float off = 0.0;
  {
    vec3 r1, r2;
    float h1, h2;
    chipCells(p / uChip.x + vec3(uSeedOffset * 1.3), r1, r2, h1, h2);
    vec4 vc = texture(tVolume, loUvw(p + r1 * uChip.x));
    float lead = uChip.w * (h1 - 0.5);
    // Outward normal of the side between this chip and its neighbour: toward the one carved deeper.
    wallN = normalize(r2 - r1) * (h2 > h1 ? 1.0 : -1.0);
    float gate = vc.r - vc.a - uChip.z + lead;
    if (gate > 0.0) {
      // A chip sinks in over a little more erosion (about a tenth of a second) instead of popping out in one frame.
      float sink = min(gate / (0.5 * uChip.w), 1.0);
      float k = 1.0 - 2.0 * dot(r1, r1);
      off = (max(g + lead, 0.25 * uChip.y) + uChip.y * max(k, 0.0)) * sink;
      if (k > 0.0) chipGrad = r1 * (4.0 * uChip.y / uChip.x) * sink;
    }
  }
  // No chip lags the erosion by more than its own depth, so none is left standing as a sliver.
  float lag = g - 0.5 * uChip.w - uChip.y;
  if (lag > off) {
    off = lag;
    chipGrad = vec3(0.0);
  }
  info = vec3(o, off, v.r);
  return o + off;
}

`;

// Uniforms of sculptureFieldGLSL: volume textures and box (volume.js), and the chips of the broken faces.
function fieldUniforms() {
  return {
    tVolume: { value: null },
    tOrigHi: { value: null },
    tNear: { value: null },
    uBoxMin: { value: new Vector3() },
    // x: coarse nodes per edge, y: hi-res nodes per edge, w: box edge length.
    uVolDims: { value: new Vector4(48, 128, 0, 2.84) },
    // Chips of the broken faces: x cell size, y scoop depth, z erosion depth at which they break, w its spread over chips.
    uChip: { value: new Vector4(0.075, 0.02, 0.03, 0.04) },
    // Original SDF above which a sample skips the erosion lookups (a fraction of a hi-res voxel).
    uOutside: { value: 0.001 },
    uSeedOffset: { value: 0 },
  };
}

// The sculpture, raymarched inside its bounding box (drawn from the inside, so it shows with the camera within it too):
// the untouched shape's hi-res SDF, carved by the coarse erosion in chips. Every pipeline pass takes the hit's depth.
function createSculptureMaterial({ steps = 96, field = fieldUniforms() } = {}) {
  const uniforms = {
    ...field,
    uAabbMin: { value: new Vector3(-1, -1, -1) },
    uAabbMax: { value: new Vector3(1, 1, 1) },
    uInvModel: { value: new Matrix4() },
    // Main camera's pixel size in radians (soft silhouettes through alpha to coverage), 0 for hard edges.
    uPixelAngle: { value: 0 },
    // 1 once no solid node is left: whatever finer bake features remain are not drawn.
    uGone: { value: 0 },
    // Debug: shows the march's step count (blue few, red many) instead of the material.
    uDebugSteps: { value: 0 },
    uLoop: { value: 0 },
    uLayerMode: { value: 0 },
    uConfetti: confettiUniform,
    uDry: { value: 0 },
    uRot: { value: new Matrix3() },
    uBaseColor: { value: new Color(PALETTES.alabaster.base) },
    uVeinColor: { value: new Color(PALETTES.alabaster.vein) },
    uAshColor: { value: new Color(PALETTES.alabaster.ash) },
    uDryColor: { value: new Color(PALETTES.alabaster.dry) },
    uDryFinish: { value: new Vector3(PALETTES.alabaster.dryRoughness, PALETTES.alabaster.dryMetal, PALETTES.alabaster.drySpecular) },
    uBaseRoughness: { value: PALETTES.alabaster.roughness },
    uBaseMetalness: { value: PALETTES.alabaster.metalness },
    uVeinFinish: { value: new Vector2(PALETTES.alabaster.veinRoughness, PALETTES.alabaster.veinMetalness) },
    uFinish: { value: new Vector2(PALETTES.alabaster.roughVar, PALETTES.alabaster.specular) },
  };

  const material = new PipelineMaterial({
    color: 0xffffff,
    roughness: 0.42,
    metalness: 0.0,
    side: BackSide,
    alphaToCoverage: true,
    fragmentHit: true,
    defines: { MARCH_STEPS: steps },
    uniforms,
    fragmentPars: /* glsl */ `
      uniform int uLayerMode;
      uniform float uDry;
      uniform mat3 uRot;
      uniform vec3 uBaseColor;
      uniform vec3 uVeinColor;
      uniform vec3 uAshColor;
      uniform vec3 uDryColor;
      uniform vec3 uDryFinish;
      uniform float uBaseRoughness;
      uniform float uBaseMetalness;
      uniform vec2 uVeinFinish;
      uniform vec2 uFinish;
      uniform vec3 uAabbMin;
      uniform vec3 uAabbMax;
      uniform mat4 uInvModel;
      uniform float uPixelAngle;
      uniform float uGone;
      uniform float uDebugSteps;
      // 0; a loop bound the compiler can't unroll, so each noise is inlined once.
      uniform int uLoop;
      ${burnFieldGLSL}
      ${colorLayersGLSL}
      ${confettiGLSL}

      #ifndef MARCH_STEPS
      #define MARCH_STEPS 96
      #endif

      ${sculptureFieldGLSL}

      // Hit state for surface().
      vec3 hitP;
      vec3 hitInfo;
      float hitAlpha;
      int marchSteps = 0;

      void pipelineFragHit(out vec3 hitWorld, out vec3 hitLocal, out vec3 hitNormal) {
        vec3 rdW = isOrthographic ? -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]) : normalize(vWorldPosition - cameraPosition);
        vec3 roW = isOrthographic ? vWorldPosition - rdW * 50.0 : cameraPosition;
        vec3 ro = (uInvModel * vec4(roW, 1.0)).xyz;
        vec3 rd = normalize(mat3(uInvModel) * rdW);
        vec3 inv = 1.0 / (rd + vec3(equal(rd, vec3(0.0))) * 1e-7);
        vec3 ta = (uAabbMin - ro) * inv, tb = (uAabbMax - ro) * inv;
        vec3 tmin = min(ta, tb), tmax = max(ta, tb);
        float tN = max(max(tmin.x, tmin.y), max(tmin.z, 0.0));
        float tF = min(min(tmax.x, tmax.y), tmax.z);
        if (tN >= tF || uGone > 0.5) discard;

        float hiVox = uVolDims.w / (uVolDims.y - 1.0);
        float loVox = uVolDims.w / (uVolDims.x - 1.0);
        #ifdef PIPELINE_SHADOW
        // The shadow map's texels are coarser than the view's pixels.
        float minStep = hiVox;
        const int REFINE = 2;
        #elif defined(PIPELINE_PREPASS)
        float minStep = 0.3 * hiVox;
        const int REFINE = 4;
        #else
        float minStep = 0.3 * hiVox;
        const int REFINE = 5;
        #endif
        // The coarse live SDF bounds the solid from below up to this, which lets empty cavities go in big steps.
        float liveMargin = uChip.z + 0.5 * uChip.w + uChip.x + 0.6 * loVox;
        #ifdef PIPELINE_COLOR
        float pixelAngle = uPixelAngle;
        #else
        float pixelAngle = 0.0;
        #endif

        // One sample site for the whole march (0), the bisection onto a crossing (1), the edge pixel's closest point (2).
        #ifdef PIPELINE_COLOR
        // The prepass found this pixel's surface already: start just before it, or skip a pixel neither it nor a
        // neighbour reached (only edge pixels march in full, for their partial coverage).
        vec3 fwd = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
        float cosF = max(dot(rdW, fwd), 1e-3);
        ivec2 px = ivec2(gl_FragCoord.xy);
        ivec2 dmax = textureSize(depthTexture, 0) - 1;
        float tPre = giLinearDepth(texelFetch(depthTexture, clamp(px, ivec2(0), dmax), 0).r) / cosF;
        if (uDebugSteps > 0.0) {
          pixelAngle = 0.0;
        } else if (tPre < tF) {
          tN = max(tN, tPre - 3.0 * hiVox);
          pixelAngle = 0.0;
        } else {
          float tNb = min(
            min(giLinearDepth(texelFetch(depthTexture, clamp(px + ivec2(1, 0), ivec2(0), dmax), 0).r), giLinearDepth(texelFetch(depthTexture, clamp(px - ivec2(1, 0), ivec2(0), dmax), 0).r)),
            min(giLinearDepth(texelFetch(depthTexture, clamp(px + ivec2(0, 1), ivec2(0), dmax), 0).r), giLinearDepth(texelFetch(depthTexture, clamp(px - ivec2(0, 1), ivec2(0), dmax), 0).r))
          ) / cosF;
          if (tNb >= tF + 0.05 || pixelAngle == 0.0) discard;
        }
        #endif
        float t = tN, tLo = tN, tHi = tN, dLo = 1.0, dHi = -1.0;
        float bestRatio = 1.0, tBest = tN;
        int mode = 0;
        int refine = 0;
        bool hit = false;
        vec3 info = vec3(0.0);
        vec3 chipGrad = vec3(0.0);
        vec3 wallN = vec3(0.0);
        for (int i = 0; i < MARCH_STEPS; i++) {
          marchSteps = i;
          float d = sculptureField(ro + rd * t, info, chipGrad, wallN);
          if (mode == 2) break;
          if (mode == 1) {
            if (d < 0.0) {
              tHi = t;
              dHi = d;
            } else {
              tLo = t;
              dLo = d;
            }
            refine++;
            if (refine > REFINE) {
              hit = true;
              break;
            }
            t = refine == REFINE ? tLo + (tHi - tLo) * dLo / max(dLo - dHi, 1e-6) : 0.5 * (tLo + tHi);
            continue;
          }
          if (d < 0.0) {
            mode = 1;
            tHi = t;
            dHi = d;
            t = 0.5 * (tLo + tHi);
            continue;
          }
          if (d < 0.02 * hiVox) {
            hit = true;
            break;
          }
          float ratio = d / max(pixelAngle * t, 1e-7);
          if (ratio < bestRatio) {
            bestRatio = ratio;
            tBest = t;
          }
          tLo = t;
          dLo = d;
          // Lower bounds of the distance to the solid: the untouched shape contains it, and the coarse live SDF.
          t += max(max(0.9 * info.x, 0.8 * (info.z - liveMargin)), max(0.3 * d, minStep));
          if (t > tF) {
            if (bestRatio >= 1.0) break;
            mode = 2;
            t = tBest;
          }
        }
        if (!hit && mode != 2) discard;
        // Edge pixels the surface only grazes cover part of the pixel.
        hitAlpha = hit ? 1.0 : 0.5 * (1.0 - bestRatio);

        vec3 p = ro + rd * t;
        // Gradient: the hi-res shape over a voxel, the coarse erosion over most of a coarse voxel, the chips exactly.
        vec3 go = vec3(0.0);
        vec3 ge = vec3(0.0);
        bool carved = info.y > 0.0;
        for (int i = 0; i < 4; i++) {
          vec3 e = vec3(i == 0 || i == 3 ? 1.0 : -1.0, i == 2 || i == 3 ? 1.0 : -1.0, i == 1 || i == 3 ? 1.0 : -1.0);
          go += e * texture(tOrigHi, hiUvw(p + e * hiVox)).r;
          if (carved) {
            vec4 v = texture(tVolume, loUvw(p + e * 0.75 * loVox));
            ge += e * (v.r - v.a);
          }
        }
        vec3 n = go / (4.0 * hiVox);
        if (info.y > 0.0) n += ge / (3.0 * loVox) + chipGrad;
        // A crossing the field jumps across is a chip's broken side: the plane between it and its neighbour.
        if (hit && mode == 1 && tHi > tLo && dLo > 0.0 && dot(wallN, wallN) > 0.0 && abs(dLo - dHi) > 4.0 * (tHi - tLo) + 0.25 * uChip.y) {
          n = wallN * length(n) + 0.15 * n;
        }
        hitP = p;
        hitInfo = info;
        hitLocal = p;
        hitWorld = (modelMatrix * vec4(p, 1.0)).xyz;
        hitNormal = normalize(mat3(modelMatrix) * n);
      }

      // Crackle (F2 - F1, gradient in grad) and a random value per cell, so crust plates lift off one at a time.
      vec2 crackleCell(vec3 p, out vec3 grad) {
        ivec3 ip = ivec3(floor(p));
        vec3 fp = fract(p);
        float d1 = 8.0;
        float d2 = 8.0;
        vec3 r1 = vec3(1.0);
        vec3 r2 = vec3(1.0);
        ivec3 c1 = ip;
        for (int z = -1; z <= 1; z++) {
          for (int y = -1; y <= 1; y++) {
            for (int x = -1; x <= 1; x++) {
              ivec3 o = ivec3(x, y, z);
              vec3 r = vec3(o) + hash33(ip + o) - fp;
              float d = dot(r, r);
              if (d < d1) {
                d2 = d1;
                r2 = r1;
                d1 = d;
                r1 = r;
                c1 = ip + o;
              } else if (d < d2) {
                d2 = d;
                r2 = r;
              }
            }
          }
        }
        float l1 = sqrt(d1);
        float l2 = sqrt(d2);
        grad = r1 / max(l1, 1e-5) - r2 / max(l2, 1e-5);
        return vec2(l2 - l1, hash31(c1 + ivec3(7, 13, 29)));
      }

      // Value noise (as valueNoise3) with its analytic gradient in yzw.
      vec4 valueNoise3d(vec3 p) {
        vec3 f = fract(p);
        vec3 u = f * f * (3.0 - 2.0 * f);
        vec3 du = 6.0 * f * (1.0 - f);
        ivec3 ip = ivec3(floor(p));
        float a = hash31(ip);
        float b = hash31(ip + ivec3(1, 0, 0));
        float c = hash31(ip + ivec3(0, 1, 0));
        float d = hash31(ip + ivec3(1, 1, 0));
        float e = hash31(ip + ivec3(0, 0, 1));
        float g = hash31(ip + ivec3(1, 0, 1));
        float h = hash31(ip + ivec3(0, 1, 1));
        float k = hash31(ip + ivec3(1, 1, 1));
        float k1 = b - a, k2 = c - a, k3 = e - a, k4 = a - b - c + d, k5 = a - c - e + h, k6 = a - b - e + g;
        float k7 = -a + b + c - d + e - g - h + k;
        float v = a + k1 * u.x + k2 * u.y + k3 * u.z + k4 * u.x * u.y + k5 * u.y * u.z + k6 * u.z * u.x + k7 * u.x * u.y * u.z;
        vec3 dv = du * vec3(
          k1 + k4 * u.y + k6 * u.z + k7 * u.y * u.z,
          k2 + k5 * u.z + k4 * u.x + k7 * u.z * u.x,
          k3 + k6 * u.x + k5 * u.y + k7 * u.x * u.y
        );
        return vec4(v, dv);
      }
    `,
    surface: /* glsl */ `
      void surface(inout Surface s) {
        s.alpha = hitAlpha;
        #ifndef PIPELINE_COLOR
        return;
        #endif
        vec3 p = hitP;
        vec4 vol = texture(tVolume, loUvw(p));
        // Carved depth below the original surface, and whether this is a broken face (antialiased over its rim).
        float carvedDepth = clamp(-hitInfo.x * 3.5, 0.0, 1.0);
        float pw = 0.5 * (length(dFdx(p)) + length(dFdy(p)));
        float lip = smoothstep(0.0, max(pw * 0.7, 1e-4), hitInfo.y);
        float ashAmt = max(clamp(vol.g, 0.0, 1.0), lip);
        float effectiveAsh = clamp(max(ashAmt, carvedDepth * 0.92), 0.0, 1.0);

        // Veining, fine veins and smudges (broad patches where the finish is duller or more polished); one call site.
        vec3 fb = vec3(0.0);
        for (int k = 0; k < 3 + uLoop; k++) {
          vec3 q = k == 0 ? p * 3.6 + vec3(uSeedOffset * 0.5) : k == 1 ? p * 12.0 - vec3(uSeedOffset * 0.3) : p * 1.6 + vec3(uSeedOffset * 0.21 + 5.0);
          float f = fbm3(q);
          fb = k == 0 ? vec3(f, fb.yz) : k == 1 ? vec3(fb.x, f, fb.z) : vec3(fb.xy, f);
        }
        float vein = fb.x;
        float fineVein = fb.y;
        float veinMask = smoothstep(0.28, 0.72, vein);
        float smudge = fb.z;
        vec3 gp = p * 85.0 + vec3(uSeedOffset * 2.7);
        // Gradient noises, one call site: pores, two grain octaves and the relief of fracture faces.
        vec4 nz0 = vec4(0.5, 0.0, 0.0, 0.0), nz1 = nz0, nz2 = nz0, nz3 = nz0;
        // Only as many as the dry crust and broken faces use.
        int noises = uDry > 0.5 && effectiveAsh > 0.0 ? (lip > 0.0 ? 4 : effectiveAsh > 0.2 || carvedDepth > 0.1 ? 3 : 1) : 0;
        for (int k = 0; k < noises + uLoop; k++) {
          vec3 q = k == 0 ? p * 26.0 + vec3(uSeedOffset) : k == 1 ? gp : k == 2 ? gp * 2.1 + 3.1 : p * 31.0 + vec3(uSeedOffset * 1.9);
          vec4 nv = valueNoise3d(q);
          if (k == 0) nz0 = nv;
          else if (k == 1) nz1 = nv;
          else if (k == 2) nz2 = nv;
          else nz3 = nv;
        }
        float pore = 0.5;
        vec3 poreGrad = vec3(0.0);
        vec2 cc = vec2(1.0, 0.5);
        vec3 crackGrad = vec3(0.0);
        float grain = 0.5;
        vec3 grainGrad = vec3(0.0);
        float blotch = 0.5;
        if (uDry > 0.5 && effectiveAsh > 0.0) {
          vec4 pn = nz0;
          pore = pn.x;
          poreGrad = pn.yzw * 26.0;
          cc = crackleCell(p * 21.0 + vec3(uSeedOffset), crackGrad);
          crackGrad *= 21.0;
          blotch = valueNoise3(p * 6.0 + vec3(uSeedOffset * 0.7 + 3.0)) * 0.6 + valueNoise3(p * 17.0 - vec3(uSeedOffset * 0.4)) * 0.4;
          // Sandy grain of the broken material: two octaves, each faded out near pixel size.
          if (effectiveAsh > 0.2 || carvedDepth > 0.1) {
            vec4 g1 = nz1;
            vec4 g2 = nz2;
            float f1 = 1.0 - smoothstep(0.12, 0.3, pw * 85.0);
            float f2 = 1.0 - smoothstep(0.12, 0.3, pw * 178.5);
            grain = 0.5 + (g1.x - 0.5) * 0.6 * f1 + (g2.x - 0.5) * 0.4 * f2;
            grainGrad = (g1.yzw * 0.6 * f1 + g2.yzw * 0.84 * f2) * 85.0;
          }
        }
        float crack = cc.x;

        // Patchy drying across the band ahead of the front: bleached, chalky and dull.
        float dryT = smoothstep(0.0, 0.2, effectiveAsh * (0.55 + 0.9 * blotch));
        // Fine craquelure in the later half of the band, antialiased.
        float crackT = smoothstep(0.1, 0.3, effectiveAsh);
        float crackW = (0.08 + 0.08 * effectiveAsh) * (0.55 + 0.9 * pore);
        float crackFw = max(length(crackGrad) * pw, 1e-4);
        float crackMask = (1.0 - smoothstep(crackW - crackFw, crackW + crackFw, crack)) * crackT * clamp(crackW / crackFw - 0.5, 0.0, 1.0);
        // Crust plates lift off cell by cell once the front arrives; broken faces are all broken material.
        float popAt = 0.36 + 0.5 * cc.y;
        float popW = max(fwidth(effectiveAsh), 0.04);
        float popped = max(max(smoothstep(popAt - popW, popAt + popW, effectiveAsh), smoothstep(0.12, 0.35, carvedDepth)), lip);
        // Craquelure only on the intact crust, never on broken or carved faces.
        float crustOnly = (1.0 - popped) * (1.0 - smoothstep(0.0, 0.04, carvedDepth));
        crackMask *= crustOnly;

        vec3 albedo;
        // Confetti behind the shell: how much shows, and its foil.
        float reveal = 0.0;
        float foil = 0.0;
        if (uLayerMode == 1) {
          vec3 layerCol = evalLayerColor(p, carvedDepth, uSeedOffset);
          vec3 intactCol = layerCol * (0.86 + 0.24 * fineVein);
          vec3 dryCol = mix(intactCol, vec3(dot(intactCol, vec3(0.299, 0.587, 0.114))), 0.35) * 1.08;
          vec3 crust = mix(intactCol, dryCol, dryT) * (1.0 - crackMask * 0.6);
          albedo = mix(crust, layerCol * (0.85 + 0.3 * grain), popped);
        } else {
          vec3 intactCol = mix(uBaseColor, uVeinColor, veinMask);
          intactCol *= (0.92 + 0.16 * fineVein) * (0.96 + 0.08 * smudge);
          float luma = dot(intactCol, vec3(0.299, 0.587, 0.114));
          // Dry crust: the material's own chalk, tarnish or frost, with a ghost of its veins.
          float baseLuma = dot(uBaseColor, vec3(0.299, 0.587, 0.114));
          vec3 dryCol = uDryColor * mix(1.0, luma / max(baseLuma, 1e-3), 0.3) * (0.92 + 0.16 * pore);
          vec3 crust = mix(intactCol, dryCol, dryT) * (1.0 - crackMask * 0.6);
          vec3 broken = uAshColor * (0.9 + 0.25 * grain) * mix(1.0, 0.94, carvedDepth);
          albedo = mix(crust, broken, popped);
          if (uLayerMode == 2) {
            float t = confettiBand(p, uSeedOffset);
            float edge = max(fwidth(t), 0.03);
            reveal = smoothstep(0.004, 0.03, carvedDepth) * max(popped, smoothstep(0.01, 0.06, carvedDepth));
            if (reveal > 0.0) {
              float b = floor(t);
              vec4 cf = mix(confettiOf(b, uSeedOffset), confettiOf(b + 1.0, uSeedOffset), smoothstep(1.0 - edge, 1.0, t - b));
              // Chips of the other colours packed in, gone before they are a pixel across.
              vec3 sr1, sr2;
              float speck, speckH2;
              chipCells(p * 48.0 + vec3(uSeedOffset), sr1, sr2, speck, speckH2);
              float speckFade = 1.0 - smoothstep(0.25, 0.5, pw * 48.0);
              if (speck < 0.4 * speckFade) cf = confettiOf(b + floor(speck / (0.08 * speckFade)) + 1.0, uSeedOffset);
              foil = cf.a;
              albedo = mix(albedo, cf.rgb * mix(0.9 + 0.2 * grain, 1.0, foil), reveal);
            }
          }
        }

        s.albedo = albedo;
        float intactRough = mix(uBaseRoughness, uVeinFinish.x, veinMask);
        intactRough *= 1.0 + uFinish.x * (smudge - 0.5) * 2.0;
        intactRough += (fineVein - 0.5) * 0.06 * (0.3 + intactRough);
        s.roughness = clamp(mix(mix(intactRough, uDryFinish.x + 0.08 * pore, dryT), 0.97, popped), 0.04, 1.0);
        float intactMetal = mix(uBaseMetalness, uVeinFinish.y, veinMask);
        s.metalness = uLayerMode == 1 ? 0.0 : clamp(mix(intactMetal, min(intactMetal, uDryFinish.y), dryT) * (1.0 - popped), 0.0, 1.0);
        s.specular = mix(mix(uFinish.y, uDryFinish.z, dryT), 0.5, popped);
        // Faint dusty sheen on dry and broken material.
        s.sheenColor = (uLayerMode == 1 ? albedo : uAshColor) * 0.25 * max(dryT * 0.5, popped);
        // Packed paper: satin with a soft sheen; foil crinkled and metallic.
        s.roughness = mix(s.roughness, mix(0.72, 0.34, foil), reveal);
        s.metalness = mix(s.metalness, foil, reveal);
        s.specular = mix(s.specular, 0.7, reveal);
        s.sheenColor = mix(s.sheenColor, albedo * 0.35, reveal);
        s.sheenRoughness = 0.75;
        // Pits between the grains.
        s.occlusion = mix(1.0, 0.86 + 0.14 * grain, popped);

        // Relief from analytic gradients (screen derivatives shade in 2x2 blocks): pores and cracks on the crust, grain once broken.
        float cw = (crack - (crackW - 0.04)) / 0.08;
        float cs = clamp(cw, 0.0, 1.0);
        float crackFade = crackT * smoothstep(1.5, 4.0, crackW / crackFw) * crustOnly;
        vec3 gCrack = -crackGrad * (6.0 * cs * (1.0 - cs) / 0.08) * crackFade;
        float poreFade = 1.0 - smoothstep(0.12, 0.3, pw * 26.0);
        float popBump = max(max(smoothstep(0.36, 0.86, effectiveAsh), smoothstep(0.12, 0.35, carvedDepth)), lip);
        vec3 gCrust = poreGrad * 0.0016 * poreFade - gCrack * 0.0008;
        // Fracture faces: grain plus a broader uneven relief, so chip sides don't shade as clean planes.
        float reliefFade = 1.0 - smoothstep(0.15, 0.4, pw * 31.0);
        vec3 gBroken = grainGrad * 0.0011 + nz3.yzw * (31.0 * 0.0022 * reliefFade * lip);
        vec3 g = uRot * (mix(gCrust, gBroken, popBump) * max(dryT, popBump));
        s.normal = normalize(s.normal - (g - s.normal * dot(g, s.normal)));
        if (uDebugSteps > 0.0) {
          float k = float(marchSteps) / uDebugSteps;
          s.albedo = vec3(0.0);
          s.emissive = vec3(k, 1.0 - abs(k * 2.0 - 1.0), 1.0 - k) * 2.0;
        }
      }
    `,
  });

  // Alpha to coverage keeps it out of the pipeline's depth pre-pass, so that variant is never drawn: don't compile it.
  const getVariant = material.getVariant.bind(material);
  material.getVariant = (name) => (name === "depth" ? skipVariant : getVariant(name));

  material.userData.uniforms = uniforms;
  return material;
}

const skipVariant = new MeshBasicMaterial({ visible: false });

// Linear albedo at the rim and added under the piece, and roughness at the centre and the rim.
const BACKDROP_DEFAULTS = {
  albedo: [0.052, 0.055, 0.065],
  poolAlbedo: [0.048, 0.046, 0.052],
  roughness: [0.86, 0.97],
};

function createBackdropMaterial(options = {}) {
  const o = { ...BACKDROP_DEFAULTS, ...options };
  return new PipelineMaterial({
    color: 0x191a1f,
    roughness: 0.94,
    metalness: 0.0,
    uniforms: {
      uFloorY: { value: FLOOR_Y },
      uAlbedo: { value: new Color().setRGB(...o.albedo) },
      uPoolAlbedo: { value: new Color().setRGB(...o.poolAlbedo) },
      uRoughness: { value: new Vector2(...o.roughness) },
      uPoolCenter: { value: new Vector2() },
      uPoolFalloff: { value: 0.065 },
      uSpecular: { value: 1 },
    },
    fragmentPars: /* glsl */ `
      uniform float uFloorY;
      uniform vec3 uAlbedo;
      uniform vec3 uPoolAlbedo;
      uniform vec2 uRoughness;
      uniform vec2 uPoolCenter;
      uniform float uPoolFalloff;
      uniform float uSpecular;
    `,
    surface: /* glsl */ `
      void surface(inout Surface s) {
        vec3 p = vWorldPosition;
        float radial = length(p.xz);
        vec2 dp = p.xz - uPoolCenter;
        float pool = exp(-dot(dp, dp) * uPoolFalloff) * smoothstep(uFloorY + 2.4, uFloorY + 0.1, p.y);
        s.albedo = uAlbedo + uPoolAlbedo * pool;
        s.roughness = mix(uRoughness.x, uRoughness.y, clamp(radial * 0.25, 0.0, 1.0));
        // Duller sheen away from the pool, so the key doesn't lift the dark studio to grey.
        s.specular = mix(uSpecular, 1.0, pool);
      }
    `,
  });
}

export {
  FLOOR_Y,
  PALETTES,
  PALETTE_NAMES,
  CONFETTI_PALETTES,
  CONFETTI_NAMES,
  confettiUniform,
  setConfettiPalette,
  createSculptureMaterial,
  fieldUniforms,
  sculptureFieldGLSL,
  createBackdropMaterial,
};
