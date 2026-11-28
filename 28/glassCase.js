// Physically grounded analytic glass/acrylic vitrine pass (Pipeline.composite, 0ms when off).
// Traces the exact analytic shapeSdf for front + back faces with:
//   - Foreground-safe dual-surface refraction (background/plinth refracts cleanly without ever
//     smearing the foreground honeycomb into empty windows)
//   - Clean, visible RGB chromatic dispersion on refracted edges & specular bevels
//   - 2nd-bounce Total Internal Reflection on grazing back faces
//   - True surface frost (blurring reflections + sampling wax-contact INSIDE the comb boundary)
import {
  WebGLRenderTarget,
  RawShaderMaterial,
  GLSL3,
  Mesh,
  Scene,
  OrthographicCamera,
  BufferGeometry,
  Float32BufferAttribute,
  HalfFloatType,
  LinearFilter,
  NoColorSpace,
  Matrix4,
  Matrix3,
  Vector2,
  Vector3,
  Color,
  Data3DTexture,
  RedFormat,
  DataUtils,
} from "three";
import { fullscreenVertex } from "shaders/pipeline/copy.js";
import { globalUniforms } from "modules/pipeline/uniforms.js";
import { N, EXTENT, CELL, sdfGLSL } from "./shapes.js";

const fragment = /* glsl */ `
precision highp float;
precision highp sampler3D;

uniform sampler2D tScene;
uniform sampler2D tDepth;
uniform sampler3D tVolume;

uniform mat4 inverseViewProjection;
uniform mat4 viewProjection;
uniform mat4 inverseProjection;
uniform vec3 cameraPos;
uniform vec2 sceneSize;

uniform mat4 objectInverse;
uniform mat3 objectRotation;
uniform vec3 objectCenter;
uniform float objectScale;

uniform samplerCube envMap;
uniform float envMapMaxLod;
uniform float envIntensity;
uniform mat3 envRotation;

uniform float uGlassCase;
uniform float uGlassIor;
uniform float uDispersion;
uniform float uGlassFrost;
uniform float uGlassTint;
uniform vec3 uWaxRimColor;

in vec2 vUv;
layout(location = 0) out vec4 outColor;

const float EXTENT = ${EXTENT.toFixed(4)};
const float CELL = ${CELL.toFixed(6)};
const float INV = ${(0.5 / EXTENT).toFixed(6)};

${sdfGLSL}

vec3 env(vec3 d, float rough) {
  return textureLod(envMap, envRotation * d, envMapMaxLod * clamp(rough, 0.0, 1.0)).rgb * envIntensity;
}

float linearSceneDist(vec2 uv) {
  vec2 c = clamp(uv, 0.001, 0.999);
  float z = textureLod(tDepth, c, 0.0).r * 2.0 - 1.0;
  vec4 v = inverseProjection * vec4(c * 2.0 - 1.0, z, 1.0);
  return length(v.xyz / v.w);
}

// Trace outward from inside the glass shell to find the exact back face exit point.
float traceExit(vec3 ro, vec3 rd, float maxT) {
  float t = 0.03;
  for (int i = 0; i < 28; i++) {
    float d = shapeSdf(ro + rd * t) - 0.016;
    if (d > 0.0) {
      t -= d * 0.85;
      break;
    }
    t += max(-d * 0.9, 0.016);
    if (t > maxT) break;
  }
  return t;
}

// Sample the background/plinth behind the glass along a refracted ray.
// Strictly rejects any pixel belonging to the closer foreground honeycomb mesh (zero smearing!).
vec3 sampleBehindGlass(vec3 worldExit, vec3 worldDir, float minBgDist, float rough) {
  vec4 clip = viewProjection * vec4(worldExit + worldDir * 1.4, 1.0);
  vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
  vec2 edge = smoothstep(vec2(0.0), vec2(0.05), uv) * smoothstep(vec2(0.0), vec2(0.05), 1.0 - uv);
  float on = clip.w > 0.0 ? edge.x * edge.y : 0.0;
  vec3 envCol = env(worldDir, rough);
  if (on < 0.01) return envCol;
  float dSample = linearSceneDist(uv);
  // Only accept pixels that are genuinely behind the glass back face (plinth/floor/backdrop),
  // never foreground honeycomb!
  float isBg = smoothstep(minBgDist - 0.12, minBgDist + 0.18, dSample);
  vec3 sceneCol = textureLod(tScene, clamp(uv, 0.002, 0.998), 0.0).rgb;
  return mix(envCol, sceneCol, on * isBg);
}

// Sample the honeycomb inside the glass with depth-guarded refractive UV offset (zero silhouette halos).
vec3 sampleInteriorComb(vec2 uv, float refDist, vec3 fallbackCol) {
  vec2 c = clamp(uv, 0.002, 0.998);
  float dS = linearSceneDist(c);
  float trust = 1.0 - smoothstep(0.16, 0.38, abs(dS - refDist));
  return mix(fallbackCol, textureLod(tScene, c, 0.0).rgb, trust);
}

void main() {
  vec3 baseCol = textureLod(tScene, vUv, 0.0).rgb;
  if (uGlassCase < 0.005) {
    outColor = vec4(baseCol, 1.0);
    return;
  }

  vec4 farClip = inverseViewProjection * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 rayWorld = normalize(farClip.xyz / farClip.w - cameraPos);
  vec3 ro = (objectInverse * vec4(cameraPos, 1.0)).xyz;
  vec3 rd = normalize(mat3(objectInverse) * rayWorld);

  float B = EXTENT - CELL * 0.4;
  vec3 invRd = 1.0 / rd;
  vec3 t0 = (-B - ro) * invRd;
  vec3 t1 = (B - ro) * invRd;
  vec3 lo = min(t0, t1);
  vec3 hi = max(t0, t1);
  float tNear = max(max(lo.x, lo.y), max(lo.z, 0.0));
  float tEnd = min(min(hi.x, hi.y), hi.z);

  if (tNear >= tEnd) {
    outColor = vec4(baseCol, 1.0);
    return;
  }

  float sceneDist = linearSceneDist(vUv);

  // Sphere-trace ONLY the exact analytic outer glass shell (offset slightly outside the comb).
  // Rays grazing a face creep along it: a larger minimum step and a bisection once inside, so silhouettes never miss.
  float t = tNear;
  float tPrev = tNear;
  bool hit = false;
  for (int i = 0; i < 64; i++) {
    float d = shapeSdf(ro + rd * t) - 0.016;
    if (d < 0.0012) {
      hit = true;
      if (d < 0.0) {
        float lo = tPrev, hi = t;
        for (int b = 0; b < 5; b++) {
          float mid = 0.5 * (lo + hi);
          if (shapeSdf(ro + rd * mid) - 0.016 < 0.0) hi = mid;
          else lo = mid;
        }
        t = hi;
      }
      break;
    }
    tPrev = t;
    t += max(d, 0.01);
    if (t > tEnd) break;
  }

  if (!hit || t * objectScale > sceneDist + 0.025) {
    outColor = vec4(baseCol, 1.0);
    return;
  }

  vec3 pEntry = ro + rd * t;
  vec3 nEntry = shapeNormal(pEntry);
  float ndv = clamp(-dot(rd, nEntry), 0.0, 1.0);

  // Physical IOR & spectral RGB chromatic dispersion.
  float iorG = uGlassIor;
  float disp = uDispersion * uGlassCase;
  float iorR = max(1.02, iorG - disp * 0.032);
  float iorB = iorG + disp * 0.038;

  float f0 = (iorG - 1.0) / (iorG + 1.0);
  f0 *= f0;
  float fresnel = f0 + (1.0 - f0) * pow(1.0 - ndv, 4.5);

  vec3 dirR = refract(rd, nEntry, 1.0 / iorR);
  vec3 dirG = refract(rd, nEntry, 1.0 / iorG);
  vec3 dirB = refract(rd, nEntry, 1.0 / iorB);
  if (dot(dirG, dirG) < 0.01) dirG = rd;
  if (dot(dirR, dirR) < 0.01) dirR = dirG;
  if (dot(dirB, dirB) < 0.01) dirB = dirG;

  // Trace to the back face of the glass shell along dirG to measure glass path & exit normal.
  float tExit = traceExit(pEntry - nEntry * 0.005, dirG, 2.6);
  vec3 pExit = pEntry + dirG * tExit;
  vec3 nExit = shapeNormal(pExit);
  float backWorldDist = (t + tExit) * objectScale;

  // Smoothly distinguish interior honeycomb pixels vs empty glass windows looking straight through.
  float isEmptyWindow = smoothstep(backWorldDist - 0.14, backWorldDist + 0.06, sceneDist);

  // 1) Interior honeycomb refraction: subtle magnification + clean RGB dispersion along curved faces.
  vec3 worldHit = cameraPos + rayWorld * sceneDist;
  float insideDist = clamp(sceneDist - t * objectScale, 0.02, 0.35);
  float mag = insideDist * 0.32;
  vec4 cR = viewProjection * vec4(worldHit + objectRotation * (dirR - rd) * mag, 1.0);
  vec4 cG = viewProjection * vec4(worldHit + objectRotation * (dirG - rd) * mag, 1.0);
  vec4 cB = viewProjection * vec4(worldHit + objectRotation * (dirB - rd) * mag, 1.0);
  vec3 combRefr;
  combRefr.r = sampleInteriorComb(cR.xy / cR.w * 0.5 + 0.5, sceneDist, baseCol).r;
  combRefr.g = sampleInteriorComb(cG.xy / cG.w * 0.5 + 0.5, sceneDist, baseCol).g;
  combRefr.b = sampleInteriorComb(cB.xy / cB.w * 0.5 + 0.5, sceneDist, baseCol).b;

  // 2) Empty glass window refraction: true dual-surface prism refraction + TIR on the back face!
  vec3 emptyRefr = baseCol;
  if (isEmptyWindow > 0.01) {
    // TIR is decided once, from green: per-channel decisions send each channel to a different part of the scene.
    vec3 outG = refract(dirG, -nExit, iorG);
    float tirG = dot(outG, outG) < 0.01 ? 1.0 : 0.0;
    vec3 outR = outG;
    vec3 outB = outG;
    if (tirG > 0.5) {
      outG = reflect(dirG, -nExit);
      outR = outG;
      outB = outG;
    } else {
      vec3 r = refract(dirR, -nExit, iorR);
      vec3 b = refract(dirB, -nExit, iorB);
      // Dispersion stays a fringe around green, fading near the critical angle where the exits swing wide.
      float spread = 0.5 * smoothstep(0.15, 0.6, abs(dot(outG, nExit)));
      if (dot(r, r) > 0.01) outR = normalize(mix(outG, r, spread));
      if (dot(b, b) > 0.01) outB = normalize(mix(outG, b, spread));
    }

    vec3 worldExit = objectCenter + objectRotation * pExit * objectScale;
    float bgRough = 0.03 + uGlassFrost * 0.38;
    emptyRefr.r = sampleBehindGlass(worldExit, objectRotation * outR, backWorldDist, bgRough).r;
    emptyRefr.g = sampleBehindGlass(worldExit, objectRotation * outG, backWorldDist, bgRough).g;
    emptyRefr.b = sampleBehindGlass(worldExit, objectRotation * outB, backWorldDist, bgRough).b;

    // Physical back-face Fresnel & Total Internal Reflection sheen.
    float cosExit = clamp(-dot(dirG, nExit), 0.0, 1.0);
    float backF = f0 + (1.0 - f0) * pow(1.0 - cosExit, 4.5);
    vec3 tirRefl = env(objectRotation * reflect(dirG, -nExit), 0.04 + uGlassFrost * 0.32);
    emptyRefr = mix(emptyRefr, tirRefl, clamp(max(tirG * 0.72, backF * 0.55), 0.0, 0.85));
  }

  vec3 refracted = mix(combRefr, emptyRefr, isEmptyWindow);

  // Subtle Beer-Lambert optical tint controlled by Glass tint slider (clear crystal -> warm smoked glass).
  vec3 absorb = mix(vec3(0.02, 0.025, 0.035), vec3(0.18, 0.28, 0.55), uGlassTint);
  refracted *= exp(-absorb * (0.35 + tExit * 0.65));

  // Front-face studio reflection (roughness driven directly by Glass frost slider!).
  float reflRough = 0.025 + uGlassFrost * 0.42;
  vec3 rWorld = objectRotation * reflect(rd, nEntry);
  vec3 refl = env(rWorld, reflRough);

  // Crisp beveled polyhedron edge highlight with visible RGB prism dispersion!
  float edgeCurv = smoothstep(0.05, 0.30, length(fwidth(nEntry)));
  vec3 prismEdge = vec3(
    env(objectRotation * reflect(rd, normalize(nEntry + vec3(0.025, 0.0, 0.0))), reflRough + 0.03).r,
    refl.g,
    env(objectRotation * reflect(rd, normalize(nEntry - vec3(0.025, 0.0, 0.0))), reflRough + 0.03).b
  );
  refl = mix(refl, prismEdge * 1.25, edgeCurv * clamp(disp, 0.0, 1.5) * 0.65);

  // Sample tVolume slightly INSIDE the comb boundary (pEntry - nEntry * 0.045) so wax-contact frost
  // actually detects where honeycomb lobes press up against the glass wall (Images 1 & 3)!
  vec3 pInner = pEntry - nEntry * 0.045;
  vec4 gVol = textureLod(tVolume, clamp(pInner * INV + 0.5, 0.004, 0.996), 0.0);
  float waxTouch = smoothstep(0.36, 0.56, gVol.r);

  // Apply frost haze (stronger on frosted glass and where beeswax presses against the glass).
  vec3 frostCol = env(objectRotation * nEntry, 0.78) * 0.55 + uWaxRimColor * (0.35 + 0.45 * waxTouch);
  float frostAmt = clamp(uGlassFrost * (0.14 + 0.46 * waxTouch) + waxTouch * 0.16 * uGlassFrost, 0.0, 0.68);
  vec3 glassCol = mix(refracted, frostCol, frostAmt);
  glassCol = mix(glassCol, refl * 1.12, clamp(fresnel * (0.85 - 0.25 * uGlassFrost) + edgeCurv * 0.30, 0.0, 0.92));

  outColor = vec4(mix(baseCol, glassCol, uGlassCase), 1.0);
}
`;

class GlassCasePass {
  constructor() {
    this.target = new WebGLRenderTarget(1, 1, {
      type: HalfFloatType,
      minFilter: LinearFilter,
      magFilter: LinearFilter,
      colorSpace: NoColorSpace,
      depthBuffer: false,
      stencilBuffer: false,
    });

    const dummySdf = new Data3DTexture(new Uint16Array([DataUtils.toHalfFloat(1.0)]), 1, 1, 1);
    dummySdf.format = RedFormat;
    dummySdf.type = HalfFloatType;
    dummySdf.minFilter = LinearFilter;
    dummySdf.magFilter = LinearFilter;
    dummySdf.needsUpdate = true;

    const dummyVol = new Data3DTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, 1);
    dummyVol.minFilter = LinearFilter;
    dummyVol.magFilter = LinearFilter;
    dummyVol.needsUpdate = true;

    this.uniforms = {
      tScene: { value: null },
      tDepth: { value: null },
      tVolume: { value: dummyVol },
      tShapeSdf: { value: dummySdf },
      shapeId: { value: 0 },
      shapeEdge: { value: 0.03 },
      inverseViewProjection: { value: new Matrix4() },
      viewProjection: { value: new Matrix4() },
      inverseProjection: { value: new Matrix4() },
      cameraPos: { value: new Vector3() },
      sceneSize: { value: new Vector2(1, 1) },
      objectInverse: { value: new Matrix4() },
      objectRotation: { value: new Matrix3() },
      objectCenter: { value: new Vector3(0, 0.85, 0) },
      objectScale: { value: 1.12 },
      envMap: globalUniforms.envMap,
      envMapMaxLod: globalUniforms.envMapMaxLod,
      envIntensity: globalUniforms.envIntensity,
      envRotation: globalUniforms.envRotation,
      uGlassCase: { value: 0.0 },
      uGlassIor: { value: 1.50 },
      uDispersion: { value: 0.65 },
      uGlassFrost: { value: 0.18 },
      uGlassTint: { value: 0.25 },
      uWaxRimColor: { value: new Color("#f8e4a0") },
    };

    const geo = new BufferGeometry();
    geo.setAttribute("position", new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.material = new RawShaderMaterial({
      glslVersion: GLSL3,
      vertexShader: fullscreenVertex,
      fragmentShader: fragment,
      uniforms: this.uniforms,
      depthTest: false,
      depthWrite: false,
    });
    this.scene = new Scene();
    this.scene.add(new Mesh(geo, this.material));
    this.camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);

    this._vp = new Matrix4();
  }

  // The case of a grid shape samples its distance field; one texture per shape, made once.
  setGrid(name, grid) {
    this._grids ??= {};
    if (!this._grids[name]) {
      if (!grid) return;
      const half = new Uint16Array(grid.length);
      for (let i = 0; i < grid.length; i++) half[i] = DataUtils.toHalfFloat(grid[i]);
      const tex = new Data3DTexture(half, N, N, N);
      tex.format = RedFormat;
      tex.type = HalfFloatType;
      tex.minFilter = LinearFilter;
      tex.magFilter = LinearFilter;
      tex.generateMipmaps = false;
      tex.needsUpdate = true;
      this._grids[name] = tex;
    }
    this.uniforms.tShapeSdf.value = this._grids[name];
  }


  syncFrom(honeycomb) {
    this.uniforms.tVolume.value = honeycomb.uniforms.tVolume.value;
    this.uniforms.objectInverse.value.copy(honeycomb.uniforms.uObjectInverse.value);
    this.uniforms.objectRotation.value.copy(honeycomb.uniforms.uObjectRotation.value);
    this.uniforms.objectCenter.value.copy(honeycomb.uniforms.objectCenter.value);
    this.uniforms.objectScale.value = honeycomb.uniforms.objectScale.value;
    this.uniforms.uGlassCase.value = honeycomb.uniforms.uGlassCase.value;
    this.uniforms.uWaxRimColor.value.copy(honeycomb.uniforms.uWaxRimColor.value);
  }

  render(renderer, hdr, { depthTexture, camera, width, height }) {
    if (this.uniforms.uGlassCase.value < 0.005) return hdr;
    if (this.target.width !== width || this.target.height !== height) {
      this.target.setSize(width, height);
    }
    this.uniforms.tScene.value = hdr;
    this.uniforms.tDepth.value = depthTexture;
    this.uniforms.sceneSize.value.set(width, height);
    this.uniforms.cameraPos.value.copy(camera.position);

    this._vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.uniforms.viewProjection.value.copy(this._vp);
    this.uniforms.inverseViewProjection.value.copy(this._vp).invert();
    this.uniforms.inverseProjection.value.copy(camera.projectionMatrix).invert();

    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    renderer.render(this.scene, this.camera);
    renderer.setRenderTarget(prev);
    return this.target.texture;
  }
}

export { GlassCasePass };
