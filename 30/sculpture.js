// Materials for the eroding sculpture and the studio cyc.
import { Color, FrontSide, Matrix3, Vector2, Vector3, Vector4 } from "three";
import { PipelineMaterial } from "modules/pipeline/PipelineMaterial.js";
import { burnFieldGLSL, fluidAtlasGLSL, colorLayersGLSL, confettiGLSL } from "./burnField.js";

const FLOOR_Y = -1.06;

// Finish per material: veins are its second phase (patina, glaze pooling, flow bands); dry is the crust ahead of the front
// (chalk that keeps the hue, tarnish on bronze, frost on obsidian; dryMetal is the metalness it keeps); ash is the powder.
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

// The eroded grid mesh, and with skin: true the fine skin of the untouched piece; both share one set of uniforms.
function createSculptureMaterial({ skin = false, shared = null } = {}) {
  const uniforms = shared ?? {
    tVolume: { value: null },
    uBoxMin: { value: new Vector3() },
    uVolDims: { value: new Vector4(48, 8, 6, 2.84) },
    // Erosion depth (live - original SDF) below which the grid mesh hides, and the range over which the skin dithers out.
    uCut: { value: new Vector3() },
    uSeedOffset: { value: 0 },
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
    side: FrontSide,
    defines: skin ? { SCULPTURE_SKIN: "" } : {},
    uniforms,
    varyings: {
      vVolInfo: "vec2",
    },
    vertexPars: /* glsl */ `
      in vec2 aVolInfo;
    `,
    vertexMain: /* glsl */ `
      vVolInfo = aVolInfo;
    `,
    fragmentPars: /* glsl */ `
      uniform float uSeedOffset;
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
      uniform sampler2D tVolume;
      uniform vec3 uBoxMin;
      uniform vec4 uVolDims;
      uniform vec3 uCut;
      ${burnFieldGLSL}
      ${fluidAtlasGLSL}
      ${colorLayersGLSL}
      ${confettiGLSL}

      // Crackle (F2 - F1) plus a random value per cell, so crust plates can lift off one at a time; grad is d(F2 - F1)/dp.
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
        vec3 p = vObjectPosition;
        vec4 vol = sampleAtlas3D(tVolume, volumeUvw(p, uBoxMin, uVolDims.w, uVolDims.x), uVolDims.x, uVolDims.y, uVolDims.z);
        float cut = vol.r - vol.a;
        #ifdef SCULPTURE_SKIN
        // The skin gives way where the live volume has eroded, dithered over a narrow band so the cut isn't a hard line.
        float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy + 0.5, vec2(0.06711056, 0.00583715))));
        if (cut > mix(uCut.y, uCut.z, ign)) {
          s.alpha = 0.0;
          return;
        }
        float ashAmt = clamp(vol.g, 0.0, 1.0);
        float carvedDepth = 0.0;
        #else
        // Under the intact skin; drawn from a little inside the skin's cut, so the seam is covered.
        if (cut < uCut.x) {
          s.alpha = 0.0;
          return;
        }
        float ashAmt = clamp(vVolInfo.x, 0.0, 1.0);
        float carvedDepth = clamp(vVolInfo.y, 0.0, 1.0);
        #endif
        float effectiveAsh = clamp(max(ashAmt, carvedDepth * 0.92), 0.0, 1.0);

        // Veining, pores and the crackle of drying fissures.
        float vein = fbm3(p * 3.6 + vec3(uSeedOffset * 0.5));
        float fineVein = fbm3(p * 12.0 - vec3(uSeedOffset * 0.3));
        float veinMask = smoothstep(0.28, 0.72, vein);
        // Smudges and wear: broad patches where the finish is duller or more polished.
        float smudge = fbm3(p * 1.6 + vec3(uSeedOffset * 0.21 + 5.0));
        vec3 gp = p * 85.0 + vec3(uSeedOffset * 2.7);
        // Dry-only detail, skipped where nothing has dried (each term is multiplied out there anyway); no screen derivatives
        // below, so the per-pixel branch is safe.
        // Footprint of a pixel in object units; relief and grain fade out well before a feature gets near it.
        float pw = 0.5 * (length(dFdx(p)) + length(dFdy(p)));
        float pore = 0.5;
        vec3 poreGrad = vec3(0.0);
        vec2 cc = vec2(1.0, 0.5);
        vec3 crackGrad = vec3(0.0);
        float grain = 0.5;
        vec3 grainGrad = vec3(0.0);
        float blotch = 0.5;
        if (uDry > 0.5 && effectiveAsh > 0.0) {
          vec4 pn = valueNoise3d(p * 26.0 + vec3(uSeedOffset));
          pore = pn.x;
          poreGrad = pn.yzw * 26.0;
          cc = crackleCell(p * 21.0 + vec3(uSeedOffset), crackGrad);
          crackGrad *= 21.0;
          blotch = valueNoise3(p * 6.0 + vec3(uSeedOffset * 0.7 + 3.0)) * 0.6 + valueNoise3(p * 17.0 - vec3(uSeedOffset * 0.4)) * 0.4;
          // Sandy grain of the broken material: two octaves, each gone before its cells are ~4 px across.
          if (effectiveAsh > 0.2 || carvedDepth > 0.1) {
            vec4 g1 = valueNoise3d(gp);
            vec4 g2 = valueNoise3d(gp * 2.1 + 3.1);
            float f1 = 1.0 - smoothstep(0.12, 0.3, pw * 85.0);
            float f2 = 1.0 - smoothstep(0.12, 0.3, pw * 178.5);
            grain = 0.5 + (g1.x - 0.5) * 0.6 * f1 + (g2.x - 0.5) * 0.4 * f2;
            grainGrad = (g1.yzw * 0.6 * f1 + g2.yzw * 0.84 * f2) * 85.0;
          }
        }
        float crack = cc.x;

        // Patchy drying across the band ahead of the front (ash up to ~0.34): bleached, chalky and dull.
        float dryT = smoothstep(0.0, 0.2, effectiveAsh * (0.55 + 0.9 * blotch));
        // Fine craquelure opens in the later half of the band; antialiased, gone once thinner than a pixel.
        float crackT = smoothstep(0.1, 0.3, effectiveAsh);
        float crackW = (0.08 + 0.08 * effectiveAsh) * (0.55 + 0.9 * pore);
        float crackFw = max(length(crackGrad) * pw, 1e-4);
        float crackMask = (1.0 - smoothstep(crackW - crackFw, crackW + crackFw, crack)) * crackT * clamp(crackW / crackFw - 0.5, 0.0, 1.0);
        // Crust plates lift off cell by cell once the front arrives; deep carving is all broken material.
        float popAt = 0.36 + 0.5 * cc.y;
        float popW = max(fwidth(effectiveAsh), 0.04);
        float popped = max(smoothstep(popAt - popW, popAt + popW, effectiveAsh), smoothstep(0.12, 0.35, carvedDepth));
        // Craquelure only on the intact crust, never on broken or carved faces.
        float crustOnly = (1.0 - popped) * (1.0 - smoothstep(0.0, 0.04, carvedDepth));
        crackMask *= crustOnly;

        vec3 albedo;
        // Confetti behind the shell: how much shows, and its foil.
        float reveal = 0.0;
        float foil = 0.0;
        if (uLayerMode == 1) {
          vec3 layerCol = evalLayerColor(p, carvedDepth, uLayerMode, uSeedOffset);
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
              vec3 speckGrad;
              float speck = crackleCell(p * 48.0 + vec3(uSeedOffset), speckGrad).y;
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

        // Relief on dry material only, from analytic gradients (screen derivatives would shade in 2x2 blocks): soft pores and
        // grooves on the crust, fine grain once broken. Heights in object units; each fades before it nears pixel size.
        float cw = (crack - (crackW - 0.04)) / 0.08;
        float cs = clamp(cw, 0.0, 1.0);
        float crackFade = crackT * smoothstep(1.5, 4.0, crackW / crackFw) * crustOnly;
        vec3 gCrack = -crackGrad * (6.0 * cs * (1.0 - cs) / 0.08) * crackFade;
        float poreFade = 1.0 - smoothstep(0.12, 0.3, pw * 26.0);
        float popBump = max(smoothstep(0.36, 0.86, effectiveAsh), smoothstep(0.12, 0.35, carvedDepth));
        vec3 gCrust = poreGrad * 0.0016 * poreFade - gCrack * 0.0008;
        vec3 gBroken = grainGrad * 0.0011;
        vec3 g = uRot * (mix(gCrust, gBroken, popBump) * max(dryT, popBump));
        s.normal = normalize(s.normal - (g - s.normal * dot(g, s.normal)));
      }
    `,
  });

  material.userData.uniforms = uniforms;
  return material;
}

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
        // Duller sheen on the backdrop away from the pool, so the key doesn't lift the dark studio to grey.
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
  createBackdropMaterial,
};
