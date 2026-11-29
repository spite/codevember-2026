import {
  Group,
  Mesh,
  InstancedMesh,
  PlaneGeometry,
  ShaderMaterial,
  Vector2,
  Vector3,
  Matrix4,
  Color,
  Object3D,
  DoubleSide,
  AdditiveBlending,
  InstancedBufferAttribute,
} from "three";

export const PORTAL_SHAPES = ["circle", "square", "triangle", "monolith"];
const SHAPE_INDEX = { circle: 0, square: 1, triangle: 2, monolith: 3 };

const SHAPE_SDF_GLSL = /* glsl */ `
float sdBox2D(vec2 p, vec2 b) {
  vec2 d = abs(p) - b;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}

float sdEqTriangle(vec2 p) {
  const float k = 1.7320508;
  p.x = abs(p.x) - 1.0;
  p.y = p.y + 1.0 / k;
  if (p.x + k * p.y > 0.0) p = vec2(p.x - k * p.y, -k * p.x - p.y) * 0.5;
  p.x -= clamp(p.x, -2.0, 0.0);
  return -length(p) * sign(p.y);
}

float sdPortalShape(vec2 p, int shape) {
  if (shape == 0) {
    return length(p) - 1.0;
  } else if (shape == 1) {
    return sdBox2D(p, vec2(0.84, 0.84)) - 0.05;
  } else if (shape == 2) {
    return sdEqTriangle(p * 1.18 + vec2(0.0, 0.16)) * 0.85;
  } else {
    // Tall monolith doorway slit (ref 6)
    return sdBox2D(p, vec2(0.36, 1.38)) - 0.02;
  }
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float vnoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash12(i), hash12(i + vec2(1.0, 0.0)), f.x),
    mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

float fbm2(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    v += a * vnoise2(p);
    p = rot * p * 2.04 + vec2(11.3, 27.1);
    a *= 0.5;
  }
  return v;
}
`;

const GOLD = new Color(1.7, 0.78, 0.2);
const GOLD_HOT = new Color(2.3, 1.6, 0.8);
const EMBER = new Color(1.1, 0.32, 0.05);

export function createPortalSystem() {
  const root = new Group();
  root.renderOrder = 2;

  const resolution = new Vector2(1280, 720);

  // 1. Depth-tested portal aperture: materializes bright with swirling energy as the shape closes, then fades smoothly into the live next landscape
  const apertureGeo = new PlaneGeometry(3.2, 3.6);
  const apertureMat = new ShaderMaterial({
    side: DoubleSide,
    depthTest: true,
    depthWrite: true,
    transparent: true,
    uniforms: {
      uNextTex: { value: null },
      uResolution: { value: resolution },
      uTime: { value: 0 },
      uShape: { value: 0 },
      uOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uAccentHot: { value: new Color(1.95, 1.55, 1.0) },
      uSecondary: { value: new Color(0.22, 0.72, 0.98) },
      uClipY: { value: -9999.0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vLocal;
      varying float vWorldY;
      void main() {
        // Plane is 3.2 x 3.6 -> local coordinates roughly [-1.6, 1.6] x [-1.8, 1.8]
        vLocal = position.xy;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldY = wp.y;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uNextTex;
      uniform vec2 uResolution;
      uniform float uTime;
      uniform int uShape;
      uniform float uOpen;
      uniform vec3 uAccent;
      uniform vec3 uAccentHot;
      uniform vec3 uSecondary;
      uniform float uClipY;
      varying vec2 vLocal;
      varying float vWorldY;
      ${SHAPE_SDF_GLSL}

      void main() {
        if (vWorldY < uClipY) discard;
        float d = sdPortalShape(vLocal, uShape);
        float angle = atan(vLocal.y, vLocal.x);
        float turbAmp = uShape == 3 ? 0.008 : 0.022;
        // Noise sampled around a circle so it wraps where atan jumps from pi to -pi
        float turb = (fbm2(vec2(cos(angle), sin(angle)) * 0.8 + vec2(0.0, uTime * 0.9)) - 0.5) * turbAmp;
        float sd = d + turb;

        if (sd > 0.0) discard;

        // Phase 1 -> 2: interior energy membrane ignites as the sparkle-traced perimeter closes (uOpen 0.12 -> 0.26)
        float sealAlpha = smoothstep(0.12, 0.26, uOpen);
        if (sealAlpha < 0.005) discard;

        vec2 screenUv = gl_FragCoord.xy / uResolution;
        // Gentle rim refraction while distant; decays to exact 0.0 before crossing so pixels align 1:1
        float closeFade = 1.0 - smoothstep(0.62, 0.86, uOpen);
        float rimBand = smoothstep(-0.16, 0.0, sd) * closeFade;
        vec2 dir = normalize(vLocal + vec2(0.0001));
        float ripple = sin(sd * 28.0 - uTime * 5.0) * 0.5 + 0.5;
        vec2 refractOffset = dir * rimBand * rimBand * (0.010 + 0.005 * ripple);

        vec2 uvR = clamp(screenUv + refractOffset * 1.15, 0.001, 0.999);
        vec2 uvG = clamp(screenUv + refractOffset * 1.0, 0.001, 0.999);
        vec2 uvB = clamp(screenUv + refractOffset * 0.85, 0.001, 0.999);

        vec3 nextCol = vec3(
          texture2D(uNextTex, uvR).r,
          texture2D(uNextTex, uvG).g,
          texture2D(uNextTex, uvB).b
        );

        // Phase 2 & 3: swirling plasma veil only needed while clearing (uOpen < 0.65); skip all fbm2 work once fully open!
        float innerGlow = exp(sd * 28.0) * (1.0 - smoothstep(0.82, 0.96, uOpen));
        vec3 rimCol = mix(uAccent, uAccentHot, innerGlow);
        vec3 col = nextCol + rimCol * innerGlow * 0.62;

        if (uOpen < 0.65) {
          float r = length(vLocal);
          float swirlAng = angle + uTime * 1.65 - r * 3.4;
          vec2 vortexUV = vec2(cos(swirlAng), sin(swirlAng)) * r * 2.2;
          float swirl1 = fbm2(vortexUV + vec2(uTime * 0.55, -uTime * 0.42));
          float swirl2 = fbm2(vortexUV * 2.4 - vec2(swirl1 * 1.7, uTime * 0.8));
          float filaments = pow(1.0 - abs(swirl2 * 2.0 - 1.0), 3.4);
          float coreBright = exp(-r * 1.7) * 0.65 + 0.35;
          float edgeHot = exp(sd * 14.0);

          float spiral = pow(0.5 + 0.5 * sin(swirlAng * 3.0 + swirl1 * 4.0), 6.0) * smoothstep(0.05, 0.75, r);
          vec3 veilCol = uSecondary * 0.05 * (1.0 - coreBright)
                       + mix(uAccent, uAccentHot, filaments) * (filaments * 0.9 + spiral * 0.7) * smoothstep(0.1, 0.9, r)
                       + uAccentHot * edgeHot * 0.9;

          float revealT = smoothstep(0.28, 0.52, uOpen - r * 0.07 + (swirl1 - 0.5) * 0.06);
          float veilAmt = (1.0 - revealT);
          col = mix(col, veilCol, veilAmt);
          float clearRing = revealT * (1.0 - revealT) * 4.0;
          col += uAccentHot * clearRing * (0.22 + 0.30 * filaments) * (1.0 - smoothstep(0.55, 0.72, uOpen));
        }

        gl_FragColor = vec4(col, sealAlpha);
      }
    `,
  });
  const apertureMesh = new Mesh(apertureGeo, apertureMat);
  apertureMesh.renderOrder = 10;
  root.add(apertureMesh);

  // 1b. Early-Z depth-only interior occluder (renders BEFORE curWorld opaque geometry so pixels behind the open portal skip curWorld shading!)
  const occluderMat = new ShaderMaterial({
    side: DoubleSide,
    transparent: false,
    colorWrite: false,
    depthTest: true,
    depthWrite: true,
    uniforms: {
      uShape: { value: 0 },
      uClipY: { value: -9999.0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vLocal;
      varying float vWorldY;
      void main() {
        vLocal = position.xy;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldY = wp.y;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform int uShape;
      uniform float uClipY;
      varying vec2 vLocal;
      varying float vWorldY;
      ${SHAPE_SDF_GLSL}
      void main() {
        if (vWorldY < uClipY) discard;
        // Conservative inner boundary inside the turbulent rim so feathered/refracting edges remain intact
        if (sdPortalShape(vLocal, uShape) > -0.045) discard;
        gl_FragColor = vec4(0.0);
      }
    `,
  });
  const occluderMesh = new Mesh(apertureGeo, occluderMat);
  occluderMesh.position.z = -0.002;
  occluderMesh.renderOrder = -10;
  occluderMesh.visible = false;
  root.add(occluderMesh);

  // 2. Nested concentric / stepped glowing energy frames (6 layers staggered in Z) that trace their shape during opening!
  const frameCount = 9;
  const frameLayers = [];
  const frameGeo = new PlaneGeometry(4.4, 4.8);

  for (let i = 0; i < frameCount; i++) {
    const mat = new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      side: DoubleSide,
      uniforms: {
        uTime: { value: 0 },
        uShape: { value: 0 },
        uOpen: { value: 0 },
        uDrawProg: { value: 0 },
        uLayerIdx: { value: i },
        uOpacity: { value: 1 },
        uAccent: { value: new Color(1.45, 0.72, 0.16) },
        uAccentHot: { value: new Color(1.95, 1.55, 1.0) },
        uSecondary: { value: new Color(0.22, 0.72, 0.98) },
        uClipY: { value: -9999.0 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vLocal;
        varying float vWorldY;
        varying float vCamDist;
        void main() {
          vLocal = position.xy;
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldY = wp.y;
          vCamDist = length(wp.xyz - cameraPosition);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform int uShape;
        uniform float uOpen;
        uniform float uDrawProg;
        uniform float uLayerIdx;
        uniform float uOpacity;
        uniform vec3 uAccent;
        uniform vec3 uAccentHot;
        uniform vec3 uSecondary;
        uniform float uClipY;
        varying vec2 vLocal;
        varying float vWorldY;
        varying float vCamDist;
        ${SHAPE_SDF_GLSL}

        void main() {
          if (vWorldY < uClipY || uOpacity < 0.005) discard;
          float d = sdPortalShape(vLocal, uShape);
          // Early-out outside the narrow glowing rim band before running 2x 4-octave fbm2!
          if (d < -0.26 || d > (uShape == 3 ? 0.36 : 0.34)) discard;
          float angle = atan(vLocal.y, vLocal.x);
          // Angular noise sampled around a circle so it wraps where atan jumps from pi to -pi
          vec2 ring = vec2(cos(angle), sin(angle));
          float n = fbm2(ring * 1.0 + vec2(uLayerIdx * 1.7, uTime * 1.15 - uLayerIdx * 0.4));
          float n2 = fbm2(vLocal * 2.4 + vec2(uTime * 0.5, -uTime * 0.7));

          // Symmetric perimeter trace starting from top (+Y, angle = PI/2) racing both ways to bottom (-PI/2)
          float topAng = abs(atan(vLocal.x, vLocal.y)) / 3.14159265; // 0 at top -> 1 at bottom
          float traceMask = smoothstep(uDrawProg + 0.04, uDrawProg - 0.08, topAng);
          // Bright sizzling spark-head flare right at the two moving drawing tips while tracing!
          float tipHot = exp(-abs(topAng - uDrawProg) * 28.0) * (1.0 - smoothstep(0.92, 1.0, uDrawProg)) * smoothstep(0.0, 0.08, uDrawProg);

          float turb = (n - 0.5) * (uShape == 3 ? 0.025 : 0.06);
          float sd = d + turb;

          // Flame flowing around the rim, broken into swirling arcs on the outer layers
          float flowAng = angle - uTime * (2.2 + uLayerIdx * 0.35) * 0.2;
          float flow = fbm2(vec2(cos(flowAng), sin(flowAng)) * 1.6 + vec2(sd * 6.0, uLayerIdx * 3.1));
          float arcAng = angle + uTime * (0.9 + uLayerIdx * 0.2) * (mod(uLayerIdx, 2.0) * 2.0 - 1.0) * 0.6;
          float arcs = uLayerIdx < 0.5 ? 1.0 : smoothstep(0.42, 0.62, fbm2(vec2(cos(arcAng), sin(arcAng)) * 0.55 + vec2(uLayerIdx * 7.3, 0.0)));
          float thickness = uLayerIdx < 0.5 ? 0.05 : 0.018;
          float ringCore = exp(-abs(sd) / thickness) * (0.55 + 0.9 * flow);
          float ringHalo = exp(-abs(sd) / (thickness * 3.2)) * (0.35 + 0.65 * n2);
          float flames = uLayerIdx < 0.5 ? pow(smoothstep(0.35, 0.85, flow), 2.0) * exp(-max(sd, 0.0) * 9.0) * step(0.0, sd + 0.02) : 0.0;
          float crackle = pow(smoothstep(0.55, 0.92, n), 2.2) * exp(-abs(sd) * 20.0);

          float layerMix = clamp(uLayerIdx / 7.0, 0.0, 1.0);
          vec3 fire = mix(uSecondary, uAccent, smoothstep(0.2, 0.8, flow));
          vec3 col = (fire * ringHalo * 0.38
                   + mix(uAccent, uAccentHot, flow) * ringCore * (1.25 - layerMix * 0.6)
                   + uAccentHot * crackle * 0.7
                   + uAccentHot * tipHot * exp(-abs(sd) * 14.0) * 2.6) * arcs
                   + fire * flames * 1.4;

          // Fade near the camera so a layer crossing the near plane never shows its clip line
          float alpha = uOpacity * traceMask * (0.85 - layerMix * 0.55) * smoothstep(4.0, 22.0, vCamDist);
          if (dot(col, vec3(1.0)) * alpha < 0.005) discard;
          gl_FragColor = vec4(col * alpha, 1.0);
        }
      `,
    });

    const mesh = new Mesh(frameGeo, mat);
    mesh.renderOrder = 11 + i;
    root.add(mesh);
    frameLayers.push({ mesh, mat, index: i });
  }

  // 3. Opening Ignition Flare & Expanding Geometric Shockwave
  const flareGeo = new PlaneGeometry(5.5, 5.5);
  const flareMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uShape: { value: 0 },
      uOpen: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uAccentHot: { value: new Color(1.95, 1.55, 1.0) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vLocal;
      void main() {
        vLocal = position.xy;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform int uShape;
      uniform float uOpen;
      uniform vec3 uAccent;
      uniform vec3 uAccentHot;
      varying vec2 vLocal;
      ${SHAPE_SDF_GLSL}

      void main() {
        float r = length(vLocal);
        // Blinding ignition star flare right as the sparkle-traced perimeter seals closed (uOpen 0.16 -> 0.42)
        float flareEnv = sin(clamp((uOpen - 0.16) / 0.26, 0.0, 1.0) * 3.14159);
        float core = exp(-r * 5.2);
        float anamorphic = exp(-abs(vLocal.y) * 16.0) * exp(-abs(vLocal.x) * 1.1);
        float crossRay = exp(-abs(vLocal.x) * 15.0) * exp(-abs(vLocal.y) * 1.7) * 0.5;
        vec3 flareCol = mix(uAccent, uAccentHot, 0.55) * (core * 1.65 + (anamorphic + crossRay) * 1.05) * flareEnv;

        // Expanding geometric shockwave ring erupting when the closed membrane begins revealing the next world
        float waveT = clamp((uOpen - 0.22) / 0.36, 0.0, 1.0);
        float waveRadius = mix(0.85, 2.25, 1.0 - pow(1.0 - waveT, 3.0));
        float waveD = sdPortalShape(vLocal / max(waveRadius, 0.01), uShape) * waveRadius;
        float waveRing = exp(-abs(waveD) * 16.0) * sin(waveT * 3.14159);
        vec3 waveCol = mix(uAccent, uAccentHot, 0.35) * waveRing * 1.15;

        vec3 col = flareCol + waveCol;
        if (dot(col, vec3(1.0)) < 0.005) discard;
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const flareMesh = new Mesh(flareGeo, flareMat);
  flareMesh.position.z = 0.25;
  flareMesh.renderOrder = 18;
  root.add(flareMesh);

  // 4. Perimeter-Tracing Sparkle Showers & Rim Sparks (420 instanced particles that actively draw the shape!)
  const sparkCount = 220;
  const sparkGeo = new PlaneGeometry(1, 1);
  const sparkMesh = new InstancedMesh(sparkGeo, null, sparkCount);
  sparkMesh.frustumCulled = false;
  sparkMesh.renderOrder = 17;

  const sparkSeed = new Float32Array(sparkCount * 4); // perimeter parameter, radialSpeed, zSpeed, size/phase
  const dummy = new Object3D();
  for (let i = 0; i < sparkCount; i++) {
    sparkSeed[i * 4] = Math.random();
    sparkSeed[i * 4 + 1] = 0.28 + Math.random() * 1.45;
    sparkSeed[i * 4 + 2] = 0.45 + Math.random() * 1.65;
    sparkSeed[i * 4 + 3] = 0.4 + Math.random() * 1.4;
    dummy.position.set(0, 0, 0);
    dummy.updateMatrix();
    sparkMesh.setMatrixAt(i, dummy.matrix);
  }
  sparkGeo.setAttribute("aSpark", new InstancedBufferAttribute(sparkSeed, 4));

  const sparkMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uShape: { value: 0 },
      uOpen: { value: 0 },
      uDrawProg: { value: 0 },
      uAccent: { value: new Color(1.45, 0.72, 0.16) },
      uAccentHot: { value: new Color(1.95, 1.55, 1.0) },
      uSecondary: { value: new Color(0.22, 0.72, 0.98) },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aSpark;
      uniform float uTime;
      uniform int uShape;
      uniform float uOpen;
      uniform float uDrawProg;
      varying vec2 vUv;
      varying float vLife;
      varying float vWarm;
      varying float vDrawBoost;

      // Perimeter parameter t in [0, 1] starting at top (+Y) going clockwise
      vec2 samplePerimeter(float t, int shape) {
        t = fract(t);
        if (shape == 0) {
          float a = 1.5707963 - t * 6.2831853;
          return vec2(cos(a), sin(a));
        } else if (shape == 1) {
          float s = t * 4.0;
          float f = fract(s) * 2.0 - 1.0;
          if (s < 0.5) return vec2(f + 1.0, 1.0) * 0.88;
          if (s < 1.5) return vec2(1.0, 1.0 - (s - 0.5) * 2.0) * 0.88;
          if (s < 2.5) return vec2(1.0 - (s - 1.5) * 2.0, -1.0) * 0.88;
          if (s < 3.5) return vec2(-1.0, -1.0 + (s - 2.5) * 2.0) * 0.88;
          return vec2(-1.0 + (s - 3.5) * 2.0, 1.0) * 0.88;
        } else if (shape == 2) {
          vec2 v0 = vec2(0.0, 0.98);
          vec2 v1 = vec2(0.98, -0.72);
          vec2 v2 = vec2(-0.98, -0.72);
          float s = t * 3.0;
          float f = fract(s);
          if (s < 1.0) return mix(v0, v1, f);
          if (s < 2.0) return mix(v1, v2, f);
          return mix(v2, v0, f);
        } else {
          float s = t * 4.0;
          if (s < 0.5) return vec2((s * 2.0) * 0.38, 1.38);
          if (s < 1.5) return vec2(0.38, (1.0 - (s - 0.5) * 2.0) * 1.38);
          if (s < 2.5) return vec2((1.0 - (s - 1.5) * 2.0) * 0.38, -1.38);
          if (s < 3.5) return vec2(-0.38, (-1.0 + (s - 2.5) * 2.0) * 1.38);
          return vec2((-1.0 + (s - 3.5) * 2.0) * 0.38, 1.38);
        }
      }

      void main() {
        vUv = uv;
        float life = fract(uTime * 0.85 * aSpark.z + aSpark.w);
        vLife = life;
        vWarm = step(0.20, fract(aSpark.x * 17.3));

        // During Phase 1 (tracing), concentrate sparks at the two symmetric racing spark-heads drawing the shape!
        float isTracing = 1.0 - smoothstep(0.85, 1.0, uDrawProg);
        float branch = step(0.5, aSpark.x); // 0 = right arc, 1 = left arc
        float headT = branch < 0.5 ? (uDrawProg * 0.5) : (1.0 - uDrawProg * 0.5);
        // Trailing spark tail behind the drawing tip + full perimeter sparks once closed
        float tailSpread = (branch < 0.5 ? -1.0 : 1.0) * fract(aSpark.x * 7.13) * 0.14;
        float tTrace = headT + tailSpread * min(uDrawProg * 2.5, 1.0);
        float tFull = aSpark.x;
        // Blend smoothly from concentrated tip-drawing shower -> full-perimeter sparks
        float perimT = mix(tFull, tTrace, isTracing * 0.88);
        vDrawBoost = 1.0 + isTracing * 0.85;

        vec2 base = samplePerimeter(perimT, uShape);
        vec2 nextP = samplePerimeter(perimT + (branch < 0.5 ? 0.01 : -0.01), uShape);
        vec2 tangent = normalize(nextP - base + vec2(0.0001));
        vec2 outDir = normalize(base + vec2(0.0001));

        // Sparks spray tangentially off the drawing tip like hot sling-ring embers, then radially outward once open
        vec2 sprayDir = normalize(mix(outDir, tangent * 0.85 + outDir * 0.55, isTracing));
        vec2 posXY = base + sprayDir * (life * (0.35 + 0.45 * isTracing) * aSpark.y);
        float posZ = life * (1.2 * (1.0 - isTracing * 0.5)) * aSpark.z - 0.15;

        vec3 vel = normalize(vec3(sprayDir * aSpark.y * 0.85, 0.9 + 0.6 * (1.0 - isTracing)));
        vec3 side = normalize(cross(vel, vec3(0.0, 0.0, 1.0)) + vec3(outDir.y, -outDir.x, 0.0) * 0.5);

        float len = (0.04 + 0.12 * aSpark.z) * (0.7 + 0.5 * isTracing);
        float wid = 0.018 * aSpark.w;
        vec3 localPos = vec3(posXY, posZ) + side * (position.x * wid) + vel * (position.y * len);

        gl_Position = projectionMatrix * modelViewMatrix * vec4(localPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uOpen;
      uniform vec3 uAccent;
      uniform vec3 uAccentHot;
      uniform vec3 uSecondary;
      varying vec2 vUv;
      varying float vLife;
      varying float vWarm;
      varying float vDrawBoost;

      void main() {
        vec2 p = vUv * 2.0 - 1.0;
        float glow = exp(-p.x * p.x * 7.5) * exp(-p.y * p.y * 3.2);
        float fade = sin(vLife * 3.14159) * smoothstep(0.005, 0.06, uOpen) * (1.0 - smoothstep(0.88, 0.985, uOpen));
        vec3 col = mix(uSecondary * 1.15, uAccent * 1.35, vWarm);
        col += uAccentHot * pow(glow, 2.2) * 0.95;
        gl_FragColor = vec4(col * glow * fade * 1.65 * vDrawBoost, 1.0);
      }
    `,
  });
  sparkMesh.material = sparkMat;
  root.add(sparkMesh);

  let currentParent = null;

  function attachTo(scene) {
    if (currentParent === scene) return;
    if (currentParent) currentParent.remove(root);
    if (scene) scene.add(root);
    currentParent = scene;
  }

  let savedNextTex = null;
  let savedResW = 1280;
  let savedResH = 720;
  let savedOccVis = false;

  function setReflPass(enabled, reflNextTex = null, reflW = 0, reflH = 0, clipY = -9999.0) {
    if (enabled) {
      savedNextTex = apertureMat.uniforms.uNextTex.value;
      savedResW = resolution.x;
      savedResH = resolution.y;
      savedOccVis = occluderMesh.visible;
      occluderMesh.visible = false;
      if (reflNextTex) apertureMat.uniforms.uNextTex.value = reflNextTex;
      if (reflW > 0 && reflH > 0) resolution.set(reflW, reflH);
      apertureMat.uniforms.uClipY.value = clipY;
    } else {
      apertureMat.uniforms.uNextTex.value = savedNextTex;
      resolution.set(savedResW, savedResH);
      occluderMesh.visible = savedOccVis;
      apertureMat.uniforms.uClipY.value = -9999.0;
    }
    for (let i = 0; i < frameLayers.length; i++) {
      frameLayers[i].mat.uniforms.uClipY.value = enabled ? clipY : -9999.0;
    }
  }

  function setSize(w, h, dpr) {
    resolution.set(Math.max(1, Math.floor(w * dpr)), Math.max(1, Math.floor(h * dpr)));
  }

  function update({ time, shapeName, openProgress, position, rotationY = 0, rotationZ = 0, nextTexture, baseScale = 15.0, palette: _palette = null, targetWidth = 0, targetHeight = 0, camPos = null }) {
    const visible = openProgress > 0.002;
    root.visible = visible;
    if (!visible) return;

    if (targetWidth > 0 && targetHeight > 0) {
      resolution.set(targetWidth, targetHeight);
    }

    const shapeIdx = SHAPE_INDEX[shapeName] ?? 0;

    const t = Math.min(Math.max(openProgress, 0), 1);
    // Perimeter traces 0 -> 1 during Phase 1 (t = 0.00 -> 0.24) while the portal is far in the distance
    const drawRaw = Math.min(Math.max(t / 0.24, 0), 1);
    const drawProg = drawRaw * drawRaw * (3.0 - 2.0 * drawRaw);
    const scale = Math.max(0.1, baseScale);

    root.position.copy(position);
    root.rotation.set(0, rotationY, rotationZ);
    root.scale.setScalar(scale);

    apertureMat.uniforms.uNextTex.value = nextTexture;
    apertureMat.uniforms.uTime.value = time;
    apertureMat.uniforms.uShape.value = shapeIdx;
    apertureMat.uniforms.uOpen.value = t;
    occluderMat.uniforms.uShape.value = shapeIdx;
    occluderMesh.visible = visible && t >= 0.27;
    {
      apertureMat.uniforms.uAccent.value.copy(GOLD);
      apertureMat.uniforms.uAccentHot.value.copy(GOLD_HOT);
      apertureMat.uniforms.uSecondary.value.copy(EMBER);
    }

    flareMat.uniforms.uTime.value = time;
    flareMat.uniforms.uShape.value = shapeIdx;
    flareMat.uniforms.uOpen.value = t;
    {
      flareMat.uniforms.uAccent.value.copy(GOLD);
      flareMat.uniforms.uAccentHot.value.copy(GOLD_HOT);
    }

    sparkMat.uniforms.uTime.value = time;
    sparkMat.uniforms.uShape.value = shapeIdx;
    sparkMat.uniforms.uOpen.value = t;
    sparkMat.uniforms.uDrawProg.value = drawProg;
    {
      sparkMat.uniforms.uAccent.value.copy(GOLD);
      sparkMat.uniforms.uAccentHot.value.copy(GOLD_HOT);
      sparkMat.uniforms.uSecondary.value.copy(EMBER);
    }

    for (let i = 0; i < frameLayers.length; i++) {
      const layer = frameLayers[i];
      const delay = i * 0.035;
      const lt = Math.min(Math.max((t - delay) / 0.36, 0), 1);
      const lEase = 1.0 - Math.pow(1.0 - lt, 3.0);

      const stepScale = 1.0 + i * (shapeIdx === 3 ? 0.1 : 0.14);
      const zOffset = i === 0 ? 0.08 : i * 0.42;

      layer.mesh.position.z = zOffset;
      layer.mesh.scale.setScalar(stepScale);

      if (shapeIdx === 3 || i === 0) {
        // Keep primary traced frame locked to the sparkle path so tips stay aligned with the perimeter!
        layer.mesh.rotation.z = 0;
      } else {
        const dir = i % 2 === 0 ? 1 : -1;
        layer.mesh.rotation.z = shapeIdx === 0 ? 0 : dir * (time * (0.10 + i * 0.025) + (1.0 - lEase) * 0.65);
      }

      layer.mat.uniforms.uTime.value = time;
      layer.mat.uniforms.uShape.value = shapeIdx;
      layer.mat.uniforms.uOpen.value = t;
      layer.mat.uniforms.uDrawProg.value = i === 0 ? drawProg : Math.min(1.0, Math.max(0.0, (t - delay) / 0.36));
      const crossFade = 1.0 - Math.max(0, Math.min(1, (t - 0.88) / 0.10));
      // Gone before the layer's plane reaches the camera, so the near clip never cuts it across the frame
      const planeDist = camPos ? camPos.z - (position.z + zOffset * scale) : 1e9;
      const nearFade = Math.min(1, Math.max(0, (planeDist - 6) / 30));
      layer.mat.uniforms.uOpacity.value = Math.min(1.0, Math.max(0.0, t / 0.08)) * (i === 0 ? 1.0 : lEase) * crossFade * nearFade;
      {
        layer.mat.uniforms.uAccent.value.copy(GOLD);
        layer.mat.uniforms.uAccentHot.value.copy(GOLD_HOT);
        layer.mat.uniforms.uSecondary.value.copy(EMBER);
      }
    }
  }

  return { root, attachTo, setReflPass, setSize, update };
}
