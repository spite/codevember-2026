import {
  Group,
  Mesh,
  PlaneGeometry,
  InstancedBufferGeometry,
  InstancedBufferAttribute,
  ShaderMaterial,
  Vector2,
  Vector3,
  Color,
  DoubleSide,
  CustomBlending,
  OneFactor,
  ZeroFactor,
} from "three";
import { nativeRandom } from "modules/random.js";

export const PORTAL_SHAPES = ["circle", "square", "triangle", "monolith"];

// Outlines in portal-local units, traced clockwise from the first vertex; circle is the unit circle traced from the top
const SHAPES = {
  circle: { verts: null, center: [0, 0], inR: 1.0 },
  square: { verts: [[-0.88, 0.88], [0.88, 0.88], [0.88, -0.88], [-0.88, -0.88]], center: [0, 0], inR: 0.88 },
  triangle: { verts: [[0, 0.88], [0.866, -0.62], [-0.866, -0.62]], center: [0, -0.12], inR: 0.5 },
  monolith: { verts: [[0, -1.05], [-0.3, -1.05], [-0.3, 1.05], [0.3, 1.05], [0.3, -1.05]], center: [0, 0], inR: 0.3 },
};

for (const shape of Object.values(SHAPES)) {
  if (!shape.verts) {
    shape.length = Math.PI * 2;
    continue;
  }
  const v = shape.verts;
  const segs = v.map((a, i) => Math.hypot(v[(i + 1) % v.length][0] - a[0], v[(i + 1) % v.length][1] - a[1]));
  shape.length = segs.reduce((a, b) => a + b, 0);
  shape.cum = [0];
  for (const l of segs) shape.cum.push(shape.cum[shape.cum.length - 1] + l / shape.length);
}

// Point and travel direction at arc parameter s (0..1) along a shape's outline
function pointAt(shape, s, out) {
  s = s - Math.floor(s);
  if (!shape.verts) {
    const a = s * Math.PI * 2;
    out.x = Math.sin(a);
    out.y = Math.cos(a);
    out.tx = Math.cos(a);
    out.ty = -Math.sin(a);
    return out;
  }
  const v = shape.verts;
  let i = 0;
  while (i < v.length - 1 && s > shape.cum[i + 1]) i++;
  const a = v[i];
  const b = v[(i + 1) % v.length];
  const f = (s - shape.cum[i]) / Math.max(1e-6, shape.cum[i + 1] - shape.cum[i]);
  out.x = a[0] + (b[0] - a[0]) * f;
  out.y = a[1] + (b[1] - a[1]) * f;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  out.tx = (b[0] - a[0]) / len;
  out.ty = (b[1] - a[1]) / len;
  return out;
}

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const smooth = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

// Timeline over openProgress t: ignite, trace the outline, close, flood the membrane, burn it open
const T = {
  ignite: [0.0, 0.03],
  trace: [0.02, 0.36],
  close: [0.36, 0.44],
  flood: [0.365, 0.43],
  open: [0.43, 0.6],
};

function traceProgress(t) {
  const x = clamp01((t - T.trace[0]) / (T.trace[1] - T.trace[0]));
  // Eases out of the ignition and into the closing point, with a brisk run between
  return 0.5 * x + 0.5 * x * x * (3 - 2 * x);
}

// Light the portal throws on the current world: spark while tracing, a flash on closing, steady once open
export function portalLightLevel(t) {
  if (t <= 0.002) return 0;
  const spark = smooth(0, T.ignite[1], t) * 0.35;
  const flash = Math.exp(-Math.pow((t - T.close[0] - 0.01) / 0.03, 2)) * 1.9;
  const steady = smooth(T.flood[0], T.open[1], t) * 0.85;
  return Math.max(spark, steady) + flash;
}

export function portalRevealsNext(t) {
  return t >= T.flood[0] - 0.005;
}

const OUTLINE_GLSL = /* glsl */ `
uniform vec2 uVerts[5];
uniform float uCum[6];
uniform int uN;
uniform float uLen;

// (signed distance to the outline, arc parameter 0..1 clockwise from the start point)
vec2 outline(vec2 p) {
  if (uN == 0) {
    float a = atan(p.x, p.y);
    return vec2(length(p) - 1.0, fract(a / 6.2831853 + 1.0));
  }
  float best = 1e9;
  float s = 0.0;
  bool inside = true;
  for (int i = 0; i < 5; i++) {
    if (i >= uN) break;
    vec2 a = uVerts[i];
    vec2 b = uVerts[i + 1 == uN ? 0 : i + 1];
    vec2 e = b - a;
    vec2 w = p - a;
    float h = clamp(dot(w, e) / dot(e, e), 0.0, 1.0);
    float d = length(w - e * h);
    if (d < best) {
      best = d;
      s = mix(uCum[i], uCum[i + 1], h);
    }
    if (e.x * w.y - e.y * w.x > 0.0) inside = false;
  }
  return vec2(inside ? -best : best, s);
}

vec2 ringOf(float s) {
  return vec2(cos(s * 6.2831853), sin(s * 6.2831853));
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

// Adds light without writing alpha: reflection targets read alpha as coverage
const GLOW_BLEND = { blending: CustomBlending, blendSrc: OneFactor, blendDst: OneFactor, blendSrcAlpha: ZeroFactor, blendDstAlpha: OneFactor };

// Lets a world's moving objects avoid coming out of the open portal (see portalClipVis)
export const portalClipUniforms = {
  uPCPortal: { value: new Vector3() },
  uPCScale: { value: 1 },
  uPCAge: { value: 0 },
  uPCVerts: { value: Array.from({ length: 5 }, () => new Vector2()) },
  uPCN: { value: 0 },
};

export const PORTAL_CLIP_GLSL = /* glsl */ `
uniform vec3 uPCPortal;
uniform float uPCScale;
uniform float uPCAge;
uniform vec2 uPCVerts[5];
uniform int uPCN;

// Distance outside the portal outline in portal-local units (negative inside); convex shapes only
float portalClipSd(vec2 p) {
  if (uPCN == 0) return length(p) - 1.0;
  float d = -1e9;
  for (int i = 0; i < 5; i++) {
    if (i >= uPCN) break;
    vec2 a = uPCVerts[i];
    vec2 b = uPCVerts[i + 1 == uPCN ? 0 : i + 1];
    vec2 e = b - a;
    if (dot(e, e) < 1e-6) continue;
    vec2 n = normalize(vec2(-e.y, e.x));
    d = max(d, dot(p - a, n));
  }
  return d;
}

// Visibility of an object centred at c (radius r) that moves toward the camera at k times the world's speed:
// 0 for one that was behind the portal plane when the portal appeared, sits inside its outline and would come out of
// it before the camera arrives; it fades while the portal is still far away. open is the material's uPortalOpen
// (0 for a world seen through a portal).
float portalClipVis(vec3 c, float r, float k, float open) {
  if (open <= 0.0 || uPCAge <= 0.0 || k <= 1.0) return 1.0;
  float dNow = c.z + r - uPCPortal.z;
  if (dNow - (k - 1.0) * uPCAge > 0.0) return 1.0;
  if (dNow + (k - 1.0) * (-uPCPortal.z) < 0.0) return 1.0;
  if (portalClipSd((c.xy - uPCPortal.xy) / uPCScale) * uPCScale > r) return 1.0;
  return 1.0 - smoothstep(0.0, 40.0, uPCAge);
}
`;

const HOT = new Color(3.0, 2.35, 1.6);
const GOLD = new Color(1.7, 0.78, 0.2);
const EMBER = new Color(1.1, 0.3, 0.05);

const PLANE_VERT = /* glsl */ `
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
`;

export function createPortalSystem() {
  const root = new Group();
  root.renderOrder = 2;

  const resolution = new Vector2(1280, 720);

  const shapeUniforms = {
    uVerts: { value: Array.from({ length: 5 }, () => new Vector2()) },
    uCum: { value: new Array(6).fill(1) },
    uN: { value: 0 },
    uLen: { value: Math.PI * 2 },
    uInR: { value: 1 },
    uCenter: { value: new Vector2() },
    uStart: { value: new Vector2() },
  };
  const colorUniforms = {
    uHot: { value: HOT },
    uGold: { value: GOLD },
    uEmber: { value: EMBER },
  };
  const timeUniform = { value: 0 };

  // 1. Aperture: transparent while the outline is traced, floods with a molten membrane once closed, then burns open from the centre onto the next world
  const apertureGeo = new PlaneGeometry(3.2, 3.6);
  const apertureMat = new ShaderMaterial({
    side: DoubleSide,
    depthTest: true,
    depthWrite: true,
    transparent: true,
    uniforms: {
      ...shapeUniforms,
      ...colorUniforms,
      uTime: timeUniform,
      uNextTex: { value: null },
      uResolution: { value: resolution },
      uFlood: { value: 0 },
      uOpenP: { value: 0 },
      uRefract: { value: 0 },
      uRimGlow: { value: 0 },
      uClipY: { value: -9999.0 },
    },
    vertexShader: PLANE_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D uNextTex;
      uniform vec2 uResolution;
      uniform float uTime;
      uniform float uFlood;
      uniform float uOpenP;
      uniform float uRefract;
      uniform float uRimGlow;
      uniform float uInR;
      uniform vec2 uCenter;
      uniform vec3 uHot;
      uniform vec3 uGold;
      uniform vec3 uEmber;
      uniform float uClipY;
      varying vec2 vLocal;
      varying float vWorldY;
      ${OUTLINE_GLSL}

      void main() {
        if (vWorldY < uClipY || uFlood <= 0.0) discard;
        float sd = outline(vLocal).x;
        if (sd > 0.0) discard;
        float depthIn = clamp(-sd / uInR, 0.0, 1.0);
        vec2 rc = vLocal - uCenter;
        float r = length(rc);
        float ang = atan(rc.y, rc.x);
        vec2 ring = vec2(cos(ang), sin(ang));

        // Membrane floods inward from the closed outline
        float fn = fbm2(ring * 1.4 + vec2(uTime * 0.5, 0.0));
        float floodFront = uFlood * 1.3;
        float membrane = smoothstep(floodFront, floodFront - 0.18, depthIn + (fn - 0.5) * 0.25);
        if (membrane < 0.004) discard;

        vec2 screenUv = gl_FragCoord.xy / uResolution;

        // Hole burns open from the centre; noise ragged edge settles to the clean outline
        float hn = fbm2(rc * 3.2 + vec2(uTime * 0.25, -uTime * 0.2));
        float holeFront = 1.0 - uOpenP * 1.25;
        float hd = depthIn - holeFront + (hn - 0.5) * 0.3 * (1.0 - uOpenP);
        float hole = uOpenP > 0.0 ? smoothstep(-0.008, 0.012, hd) : 0.0;
        float burnLive = step(0.0001, uOpenP) * (1.0 - smoothstep(0.8, 1.0, uOpenP));
        float burn = exp(-abs(hd) * 55.0) * burnLive;
        float char = exp(-max(-hd, 0.0) * 14.0) * (1.0 - hole) * burnLive;

        vec3 col = vec3(0.0);
        float rimBand = exp(sd * 9.0);
        if (hole < 0.999) {
          // Molten membrane: swirling filaments over a dim, warped glimpse of the next world
          float swirlAng = ang + uTime * 1.3 - r * 3.0;
          vec2 vortexUV = vec2(cos(swirlAng), sin(swirlAng)) * r * 2.2;
          float s1 = fbm2(vortexUV + vec2(uTime * 0.45, -uTime * 0.35));
          float s2 = fbm2(vortexUV * 2.3 - vec2(s1 * 1.8, uTime * 0.7));
          float fil = pow(1.0 - abs(s2 * 2.0 - 1.0), 4.0);
          vec2 warp = (vec2(s1, s2) - 0.5) * 0.06;
          vec3 behind = texture2D(uNextTex, clamp(screenUv + warp, 0.001, 0.999)).rgb;
          vec3 mem = behind * 0.35
                   + uEmber * (0.25 + 0.5 * s1)
                   + uGold * fil * 1.4
                   + uHot * pow(fil, 3.0) * 0.8
                   + uHot * rimBand * 1.2;
          // Fresh membrane front glows hot as it rolls inward
          float front = exp(-abs(depthIn - floodFront + 0.09) * 18.0) * (1.0 - smoothstep(0.9, 1.0, uFlood));
          mem += uHot * front * 1.4;
          mem = mix(mem, uEmber * 0.15, char * 0.6);
          col = mem;
        }
        if (hole > 0.001) {
          float refr = uRefract * rimBand;
          vec2 dir = normalize(rc + vec2(1e-4));
          float ripple = sin(sd * 30.0 - uTime * 5.0) * 0.5 + 0.5;
          vec2 off = dir * refr * (0.012 + 0.006 * ripple);
          vec3 nextCol = vec3(
            texture2D(uNextTex, clamp(screenUv + off * 1.15, 0.001, 0.999)).r,
            texture2D(uNextTex, clamp(screenUv + off, 0.001, 0.999)).g,
            texture2D(uNextTex, clamp(screenUv + off * 0.85, 0.001, 0.999)).b
          );
          nextCol += mix(uGold, uHot, rimBand) * exp(sd * 30.0) * uRimGlow;
          col = hole >= 0.999 ? nextCol : mix(col, nextCol, hole);
        }
        col += mix(uGold, uHot, burn) * burn * 2.6;
        gl_FragColor = vec4(col, membrane);
      }
    `,
  });
  const apertureMesh = new Mesh(apertureGeo, apertureMat);
  apertureMesh.renderOrder = 10;
  root.add(apertureMesh);

  // 1b. Depth-only interior drawn before the current world, so pixels behind the open portal skip its shading
  const occluderMat = new ShaderMaterial({
    side: DoubleSide,
    colorWrite: false,
    depthTest: true,
    depthWrite: true,
    uniforms: { ...shapeUniforms },
    vertexShader: PLANE_VERT,
    fragmentShader: /* glsl */ `
      varying vec2 vLocal;
      ${OUTLINE_GLSL}
      void main() {
        if (outline(vLocal).x > -0.045) discard;
        gl_FragColor = vec4(0.0);
      }
    `,
  });
  const occluderMesh = new Mesh(apertureGeo, occluderMat);
  occluderMesh.position.z = -0.002;
  occluderMesh.renderOrder = -10;
  occluderMesh.visible = false;
  root.add(occluderMesh);

  // 2. Rim (layer 0) traced by the spark head, plus echo frames that cascade out toward the camera once it closes
  const echoCount = 6;
  const frameGeo = new PlaneGeometry(4.4, 4.8);
  const frameLayers = [];
  for (let i = 0; i <= echoCount; i++) {
    const mat = new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      ...GLOW_BLEND,
      side: DoubleSide,
      uniforms: {
        ...shapeUniforms,
        ...colorUniforms,
        uTime: timeUniform,
        uDraw: { value: 0 },
        uClose: { value: 0 },
        uFlash: { value: 0 },
        uSteady: { value: 0 },
        uOpacity: { value: 0 },
        uEcho: { value: i },
        uHeadP: { value: new Vector2() },
        uClipY: { value: -9999.0 },
      },
      vertexShader: PLANE_VERT,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uDraw;
        uniform float uClose;
        uniform float uFlash;
        uniform float uSteady;
        uniform float uOpacity;
        uniform float uEcho;
        uniform float uClipY;
        uniform vec2 uStart;
        uniform vec2 uHeadP;
        uniform vec3 uHot;
        uniform vec3 uGold;
        uniform vec3 uEmber;
        varying vec2 vLocal;
        varying float vWorldY;
        varying float vCamDist;
        ${OUTLINE_GLSL}

        void main() {
          if (vWorldY < uClipY || uOpacity < 0.003) discard;
          vec2 o = outline(vLocal);
          float sd = o.x;
          float s = o.y;
          float ad = abs(sd);
          if (ad > (uEcho > 0.5 ? 0.16 : 0.42)) discard;
          float px = max(length(fwidth(vLocal)), 1e-4);

          // Length of outline behind the drawing head; negative is not drawn yet
          float behind = (uDraw - s) * uLen;
          float cooled = max(behind, 0.0);
          if (uDraw >= 1.0) {
            // Closed: heat is measured from the closing point both ways so the outline has no seam there
            cooled = min(s, 1.0 - s) * uLen;
          } else if (behind < 0.0) {
            // Round caps at the start point and the head instead of a cut across the glow
            float dS = length(vLocal - uStart);
            float dH = length(vLocal - uHeadP);
            ad = min(dS, dH);
            cooled = dH < dS ? 0.0 : uDraw * uLen;
          }
          if (ad > (uEcho > 0.5 ? 0.16 : 0.42)) discard;
          float drawn = 1.0;
          float heat = exp(-cooled * 1.3) * (1.0 - uSteady);

          float w = max(0.006 + 0.006 * heat, px * 0.75);
          float core = exp(-ad * ad / (w * w));
          float halo = exp(-ad / (0.035 + 0.03 * heat));
          // Echo halos reach zero before their discard distance, so they end without a hard ring
          if (uEcho > 0.5) halo *= smoothstep(0.16, 0.08, ad);
          vec3 col;

          if (uEcho > 0.5) {
            // Runway pulses travel down the echo corridor into the portal
            float run = 0.45 + 0.55 * pow(0.5 + 0.5 * sin(uTime * 4.0 + uEcho * 1.1), 3.0);
            col = (uHot * core * 0.9 + uGold * halo * 0.4) * run;
          } else {
            float arcFromStart = min(s, 1.0 - s) * uLen;
            float pulse = uClose > 0.0 ? exp(-abs(arcFromStart - uClose * uLen * 0.5) * 6.0) * (1.0 - uClose) : 0.0;
            // Reaches zero before the discard distance, so the glow has no hard edge there
            float wide = exp(-ad / 0.16) * smoothstep(0.42, 0.2, ad);
            vec2 ring = ringOf(s);
            float flick = fbm2(ring * 2.5 + vec2(uTime * 0.9, uTime * 0.3));
            float flow = pow(0.5 + 0.5 * sin(6.2831853 * (s * 6.0 - uTime * 0.35) + flick * 3.0), 8.0);
            float fn = fbm2(ring * 3.2 + vec2(sd * 7.0 - uTime * 1.6, uTime * 0.4));
            float flames = smoothstep(0.5, 0.85, fn) * exp(-max(sd, 0.0) * 11.0) * smoothstep(-0.01, 0.02, sd);
            col = uHot * core * (0.7 + 1.8 * heat + 3.0 * pulse + uFlash * 1.6 + uSteady * (0.25 + 0.9 * flow))
                + uGold * halo * (0.35 + 0.9 * heat + 1.2 * pulse + uFlash + uSteady * (0.35 + 0.5 * flick))
                + uEmber * wide * (0.12 + 0.5 * uFlash + 0.25 * uSteady)
                + mix(uGold, uHot, fn) * flames * uSteady * 1.1;
          }
          // Fade near the camera so a layer crossing the near plane never shows its clip line
          float alpha = uOpacity * drawn * smoothstep(4.0, 22.0, vCamDist);
          if (dot(col, vec3(1.0)) * alpha < 0.004) discard;
          gl_FragColor = vec4(col * alpha, 1.0);
        }
      `,
    });
    const mesh = new Mesh(frameGeo, mat);
    mesh.renderOrder = 11 + i;
    root.add(mesh);
    frameLayers.push({ mesh, mat, index: i });
  }

  // 3. Shockwave that rolls outward in the portal's shape when the outline closes
  const shockMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    ...GLOW_BLEND,
    side: DoubleSide,
    uniforms: { ...shapeUniforms, ...colorUniforms, uWave: { value: 0 } },
    vertexShader: PLANE_VERT,
    fragmentShader: /* glsl */ `
      uniform float uWave;
      uniform vec3 uHot;
      uniform vec3 uGold;
      uniform vec2 uCenter;
      varying vec2 vLocal;
      ${OUTLINE_GLSL}
      void main() {
        float sc = mix(1.0, 2.1, 1.0 - pow(1.0 - uWave, 3.0));
        vec2 p = (vLocal - uCenter) / sc + uCenter;
        float d = outline(p).x * sc;
        float env = sin(uWave * 3.14159) * (1.0 - uWave);
        float ring = exp(-abs(d) * 22.0) + exp(-max(-d, 0.0) * 5.0) * step(d, 0.0) * 0.15;
        vec3 col = mix(uGold, uHot, 0.4) * ring * env * 1.6;
        if (dot(col, vec3(1.0)) < 0.004) discard;
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const shockMesh = new Mesh(new PlaneGeometry(9, 9.5), shockMat);
  shockMesh.position.z = 0.05;
  shockMesh.renderOrder = 18;
  root.add(shockMesh);

  // 4. Screen-sized flare that rides the drawing head (and blooms on ignition and closing)
  const flareMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    ...GLOW_BLEND,
    uniforms: {
      ...colorUniforms,
      uTime: timeUniform,
      uHead: { value: new Vector2() },
      uFlare: { value: 0 },
      uResolution: { value: resolution },
    },
    vertexShader: /* glsl */ `
      uniform vec2 uHead;
      uniform float uFlare;
      uniform vec2 uResolution;
      varying vec2 vQ;
      void main() {
        vQ = position.xy;
        vec4 c = projectionMatrix * modelViewMatrix * vec4(uHead, 0.03, 1.0);
        float sizePx = uResolution.y * (0.025 + 0.06 * sqrt(uFlare));
        c.xy += position.xy * vec2(3.0, 1.0) * sizePx * 2.0 / uResolution * c.w;
        gl_Position = c;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uFlare;
      uniform vec3 uHot;
      uniform vec3 uGold;
      varying vec2 vQ;
      void main() {
        vec2 q = vQ * vec2(3.0, 1.0);
        float r = length(q);
        float core = exp(-r * 14.0) * 2.5 + exp(-r * 4.5) * 0.5;
        float streak = exp(-abs(q.y) * 60.0) * exp(-abs(q.x) * 1.4) * 0.9;
        float a = uTime * 0.6;
        vec2 rq = mat2(cos(a), -sin(a), sin(a), cos(a)) * q;
        float star = (exp(-abs(rq.x) * 70.0) + exp(-abs(rq.y) * 70.0)) * exp(-r * 5.0) * 0.6;
        float flicker = 0.85 + 0.15 * sin(uTime * 53.0) * sin(uTime * 31.0);
        vec3 col = (uHot * core + mix(uGold, uHot, 0.5) * (streak + star)) * uFlare * flicker;
        col *= smoothstep(1.0, 0.7, max(abs(vQ.x), abs(vQ.y)));
        if (dot(col, vec3(1.0)) < 0.003) discard;
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const flareMesh = new Mesh(new PlaneGeometry(2, 2), flareMat);
  flareMesh.frustumCulled = false;
  flareMesh.renderOrder = 20;
  root.add(flareMesh);

  // 5. Sparks: CPU-simulated streaks shed by the drawing head, burst on closing, embers off the burning hole
  const MAX_SPARKS = 900;
  const sparkPos = new Float32Array(MAX_SPARKS * 4); // xyz, age 0..1 (>= 1 dead)
  const sparkVel = new Float32Array(MAX_SPARKS * 4); // xyz, size
  const sparkLife = new Float32Array(MAX_SPARKS); // seconds
  const sparkHeat = new Float32Array(MAX_SPARKS);
  for (let i = 0; i < MAX_SPARKS; i++) sparkPos[i * 4 + 3] = 1;
  const sparkGeo = new InstancedBufferGeometry();
  const quad = new PlaneGeometry(2, 2);
  sparkGeo.index = quad.index;
  sparkGeo.setAttribute("position", quad.getAttribute("position"));
  const aPos = new InstancedBufferAttribute(sparkPos, 4);
  const aVel = new InstancedBufferAttribute(sparkVel, 4);
  const aHeat = new InstancedBufferAttribute(sparkHeat, 1);
  sparkGeo.setAttribute("aPos", aPos);
  sparkGeo.setAttribute("aVel", aVel);
  sparkGeo.setAttribute("aHeat", aHeat);
  sparkGeo.instanceCount = MAX_SPARKS;
  const sparkMat = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    ...GLOW_BLEND,
    uniforms: { ...colorUniforms, uResolution: { value: resolution }, uScale: { value: 16 } },
    vertexShader: /* glsl */ `
      attribute vec4 aPos;
      attribute vec4 aVel;
      attribute float aHeat;
      uniform vec2 uResolution;
      uniform float uScale;
      varying vec2 vQ;
      varying float vAge;
      varying float vHeat;
      varying float vGain;
      void main() {
        vQ = position.xy;
        vAge = aPos.w;
        vHeat = aHeat;
        vec4 p0 = projectionMatrix * modelViewMatrix * vec4(aPos.xyz, 1.0);
        vec4 p1 = projectionMatrix * modelViewMatrix * vec4(aPos.xyz - aVel.xyz * 0.045, 1.0);
        if (aPos.w >= 1.0 || p0.w <= 0.1 || p1.w <= 0.1) {
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        vec2 half_ = uResolution * 0.5;
        vec2 s0 = p0.xy / p0.w * half_;
        vec2 s1 = p1.xy / p1.w * half_;
        vec2 d = s0 - s1;
        float len = length(d);
        vec2 dir = len > 1e-3 ? d / len : vec2(1.0, 0.0);
        vec2 nrm = vec2(-dir.y, dir.x);
        float sizePx = aVel.w * uScale * projectionMatrix[1][1] * half_.y / p0.w;
        float hw = max(sizePx, 0.85);
        vGain = clamp(sizePx / hw, 0.35, 1.0);
        vec2 sp = mix(s1, s0, position.x * 0.5 + 0.5) + dir * position.x * hw + nrm * position.y * hw;
        gl_Position = vec4(sp / half_ * p0.w, p0.z, p0.w);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uHot;
      uniform vec3 uGold;
      uniform vec3 uEmber;
      varying vec2 vQ;
      varying float vAge;
      varying float vHeat;
      varying float vGain;
      void main() {
        float across = exp(-vQ.y * vQ.y * 3.5);
        float along = smoothstep(-1.0, 0.6, vQ.x) * smoothstep(1.0, 0.75, vQ.x);
        float h = vHeat * (1.0 - vAge);
        vec3 col = mix(uEmber, uGold, smoothstep(0.1, 0.5, h));
        col = mix(col, uHot, smoothstep(0.5, 0.95, h));
        float fade = smoothstep(1.0, 0.6, vAge) * smoothstep(0.0, 0.04, vAge);
        gl_FragColor = vec4(col * across * along * fade * vGain * 2.2, 1.0);
      }
    `,
  });
  const sparkMesh = new Mesh(sparkGeo, sparkMat);
  sparkMesh.frustumCulled = false;
  sparkMesh.renderOrder = 17;
  root.add(sparkMesh);

  let sparkCursor = 0;
  let sparksAlive = false;
  function emit(x, y, z, vx, vy, vz, life, size, heat) {
    const i = sparkCursor;
    sparkCursor = (sparkCursor + 1) % MAX_SPARKS;
    sparkPos[i * 4] = x;
    sparkPos[i * 4 + 1] = y;
    sparkPos[i * 4 + 2] = z;
    sparkPos[i * 4 + 3] = 0;
    sparkVel[i * 4] = vx;
    sparkVel[i * 4 + 1] = vy;
    sparkVel[i * 4 + 2] = vz;
    sparkVel[i * 4 + 3] = size;
    sparkLife[i] = life;
    sparkHeat[i] = heat;
    sparksAlive = true;
  }
  function killSparks() {
    for (let i = 0; i < MAX_SPARKS; i++) sparkPos[i * 4 + 3] = 1;
    aPos.needsUpdate = true;
    sparksAlive = false;
  }
  function stepSparks(dt) {
    if (!sparksAlive || dt <= 0) return;
    const drag = Math.exp(-dt * 1.6);
    let any = false;
    for (let i = 0; i < MAX_SPARKS; i++) {
      const k = i * 4;
      if (sparkPos[k + 3] >= 1) continue;
      any = true;
      sparkPos[k + 3] = Math.min(1, sparkPos[k + 3] + dt / sparkLife[i]);
      sparkVel[k] *= drag;
      sparkVel[k + 1] = sparkVel[k + 1] * drag - 0.9 * dt;
      sparkVel[k + 2] *= drag;
      sparkPos[k] += sparkVel[k] * dt;
      sparkPos[k + 1] += sparkVel[k + 1] * dt;
      sparkPos[k + 2] += sparkVel[k + 2] * dt;
    }
    sparksAlive = any;
    aPos.needsUpdate = true;
    aVel.needsUpdate = true;
    aHeat.needsUpdate = true;
  }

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
    for (const layer of frameLayers) layer.mat.uniforms.uClipY.value = enabled ? clipY : -9999.0;
  }

  function setSize(w, h, dpr) {
    resolution.set(Math.max(1, Math.floor(w * dpr)), Math.max(1, Math.floor(h * dpr)));
  }

  let currentShape = null;
  function setShape(name) {
    if (currentShape === name) return;
    currentShape = name;
    const shape = SHAPES[name] || SHAPES.circle;
    const verts = shape.verts || [];
    shapeUniforms.uN.value = verts.length;
    for (let i = 0; i < 5; i++) {
      const v = verts[i] || [0, 0];
      shapeUniforms.uVerts.value[i].set(v[0], v[1]);
    }
    for (let i = 0; i < 6; i++) shapeUniforms.uCum.value[i] = shape.cum ? (shape.cum[i] ?? 1) : 1;
    shapeUniforms.uLen.value = shape.length;
    shapeUniforms.uInR.value = shape.inR;
    shapeUniforms.uCenter.value.set(shape.center[0], shape.center[1]);
    const start = pointAt(shape, 0, { x: 0, y: 0, tx: 0, ty: 0 });
    shapeUniforms.uStart.value.set(start.x, start.y);
  }

  const head = { x: 0, y: 0, tx: 1, ty: 0 };
  const tmp = { x: 0, y: 0, tx: 1, ty: 0 };
  let lastTime = null;
  let lastT = 0;
  let lastDraw = 0;
  let traceAcc = 0;
  let steadyAcc = 0;
  let emberAcc = 0;
  let burstDone = false;

  function update({ time, shapeName, openProgress, age = 0, fadeIn = 1, position, rotationY = 0, rotationZ = 0, nextTexture, baseScale = 15.0, targetWidth = 0, targetHeight = 0, camPos = null }) {
    const t = clamp01(openProgress);
    const dt = lastTime === null ? 0 : Math.min(0.1, Math.max(0, time - lastTime));
    lastTime = time;

    // A new portal (or a jump back in the cycle) starts with no sparks from the last one
    if (t < lastT - 0.05 || t <= 0.002) {
      if (sparksAlive) killSparks();
      burstDone = false;
      lastDraw = 0;
    }
    lastT = t;

    const visible = t > 0.002;
    root.visible = visible;
    portalClipUniforms.uPCAge.value = visible ? age : 0;
    if (!visible) return;

    if (targetWidth > 0 && targetHeight > 0) resolution.set(targetWidth, targetHeight);
    setShape(shapeName);
    const shape = SHAPES[shapeName] || SHAPES.circle;
    const scale = Math.max(0.1, baseScale);
    root.position.copy(position);
    root.rotation.set(0, rotationY, rotationZ);
    root.scale.setScalar(scale);
    timeUniform.value = time;
    portalClipUniforms.uPCPortal.value.copy(position);
    portalClipUniforms.uPCScale.value = scale;
    portalClipUniforms.uPCN.value = shapeUniforms.uN.value;
    for (let i = 0; i < 5; i++) portalClipUniforms.uPCVerts.value[i].copy(shapeUniforms.uVerts.value[i]);

    const draw = traceProgress(t);
    const closeP = clamp01((t - T.close[0]) / (T.close[1] - T.close[0]));
    const flood = clamp01((t - T.flood[0]) / (T.flood[1] - T.flood[0]));
    const openP = smooth(T.open[0], T.open[1], t);
    const steady = smooth(T.close[0], T.open[1], t);
    const flash = Math.exp(-Math.pow((t - T.close[0] - 0.008) / 0.022, 2));

    // Aperture
    apertureMat.uniforms.uNextTex.value = nextTexture;
    apertureMat.uniforms.uFlood.value = flood;
    apertureMat.uniforms.uOpenP.value = openP;
    apertureMat.uniforms.uRefract.value = 1 - smooth(0.62, 0.86, t);
    apertureMat.uniforms.uRimGlow.value = 0.6 * (1 - smooth(0.8, 0.96, t));
    occluderMesh.visible = flood >= 1;

    // Rim and echoes
    const crossFade = 1 - smooth(0.88, 0.98, t);
    for (const layer of frameLayers) {
      const i = layer.index;
      const u = layer.mat.uniforms;
      let z = 0.02;
      let opacity;
      if (i === 0) {
        u.uDraw.value = draw;
        pointAt(shape, draw, tmp);
        u.uHeadP.value.set(tmp.x, tmp.y);
        u.uClose.value = closeP;
        u.uFlash.value = flash;
        u.uSteady.value = steady;
        opacity = smooth(T.ignite[0], T.ignite[1], t) * crossFade;
        layer.mesh.scale.setScalar(1);
      } else {
        const start = T.close[0] + 0.015 + i * 0.022;
        const e = clamp01((t - start) / 0.09);
        const ease = 1 - Math.pow(1 - e, 3);
        z = i * 0.62 * ease;
        u.uDraw.value = clamp01(e * 1.6);
        u.uSteady.value = clamp01((e - 0.6) / 0.4);
        pointAt(shape, u.uDraw.value, tmp);
        u.uHeadP.value.set(tmp.x, tmp.y);
        layer.mesh.scale.setScalar(1 + i * 0.035 * ease);
        opacity = (e > 0 ? 1 : 0) * Math.pow(0.78, i) * crossFade;
      }
      layer.mesh.position.z = z;
      // Gone before the layer's plane reaches the camera, so the near clip never cuts it across the frame
      const planeDist = camPos ? camPos.z - (position.z + z * scale) : 1e9;
      u.uOpacity.value = opacity * fadeIn * clamp01((planeDist - 6) / 30);
      layer.mesh.visible = u.uOpacity.value > 0.003;
    }

    // Shockwave
    const wave = clamp01((t - T.close[0]) / 0.12);
    shockMat.uniforms.uWave.value = wave;
    shockMesh.visible = wave > 0 && wave < 1;

    // Head flare: ignites at the start point, rides the head, blooms where the outline closes, then dies
    pointAt(shape, draw, head);
    const ignite = smooth(T.ignite[0], T.ignite[1], t);
    const igniteBurst = Math.exp(-Math.pow((t - 0.02) / 0.015, 2)) * 0.8;
    const tracing = t < T.trace[1] ? 1 : 0;
    const flareLevel = ignite * (0.55 + igniteBurst) * (tracing ? 1 : 0) + flash * 2.2 + (1 - smooth(T.close[0], T.close[0] + 0.07, t)) * (1 - tracing) * 0.6;
    flareMat.uniforms.uHead.value.set(head.x, head.y);
    flareMat.uniforms.uFlare.value = flareLevel * fadeIn;
    flareMesh.visible = flareLevel > 0.005;

    // Sparks
    sparkMat.uniforms.uScale.value = scale;
    if (dt > 0) {
      const r = nativeRandom;
      if (tracing && t > T.trace[0]) {
        const span = Math.max(0, draw - lastDraw);
        traceAcc += dt * 260;
        const n = Math.floor(traceAcc);
        traceAcc -= n;
        for (let k = 0; k < n; k++) {
          // Spread emission along the stretch the head covered this frame
          pointAt(shape, draw - span * r(), tmp);
          const nx = -tmp.ty;
          const ny = tmp.tx;
          const back = 0.15 + r() * 0.7;
          const side = (r() - 0.35) * 0.9;
          emit(tmp.x, tmp.y, 0.02,
            -tmp.tx * back + nx * side + (r() - 0.5) * 0.2,
            -tmp.ty * back + ny * side + 0.15 + (r() - 0.5) * 0.2,
            (r() - 0.3) * 0.6,
            0.45 + r() * 0.9, 0.0035 + r() * 0.004, 0.75 + r() * 0.25);
        }
      }
      if (!burstDone && t >= T.close[0]) {
        burstDone = true;
        for (let k = 0; k < 380; k++) {
          const s = r();
          pointAt(shape, s, tmp);
          // Hottest and densest where the outline closed
          const nearStart = Math.exp(-Math.min(s, 1 - s) * 8);
          if (r() > 0.35 + 0.65 * nearStart) continue;
          const sp = 0.3 + r() * 1.1 + nearStart * 0.8;
          emit(tmp.x, tmp.y, 0.02,
            -tmp.ty * sp + (r() - 0.5) * 0.3,
            tmp.tx * sp + (r() - 0.5) * 0.3,
            (r() - 0.2) * 1.2,
            0.6 + r() * 1.1, 0.004 + r() * 0.005, 0.85 + r() * 0.15);
        }
      }
      if (openP > 0 && openP < 0.95) {
        emberAcc += dt * 240;
        const n = Math.floor(emberAcc);
        emberAcc -= n;
        const hs = clamp01(openP * 1.25);
        for (let k = 0; k < n; k++) {
          pointAt(shape, r(), tmp);
          const cx = shape.center[0];
          const cy = shape.center[1];
          const x = cx + (tmp.x - cx) * hs;
          const y = cy + (tmp.y - cy) * hs;
          const dx = x - cx;
          const dy = y - cy;
          const dl = Math.hypot(dx, dy) + 1e-4;
          const sp = 0.1 + r() * 0.35;
          emit(x, y, 0.03, (dx / dl) * sp, (dy / dl) * sp + 0.1, 0.2 + r() * 0.8, 0.35 + r() * 0.6, 0.003 + r() * 0.003, 0.6 + r() * 0.4);
        }
      }
      if (steady > 0.5 && t < 0.9) {
        steadyAcc += dt * 45;
        const n = Math.floor(steadyAcc);
        steadyAcc -= n;
        for (let k = 0; k < n; k++) {
          pointAt(shape, r(), tmp);
          const sp = 0.06 + r() * 0.2;
          emit(tmp.x, tmp.y, 0.02, -tmp.ty * sp, tmp.tx * sp + 0.12, 0.1 + r() * 0.4, 0.8 + r() * 1.2, 0.003 + r() * 0.004, 0.5 + r() * 0.3);
        }
      }
      lastDraw = draw;
    }
    stepSparks(dt);
    sparkMesh.visible = sparksAlive;
  }

  return { root, attachTo, setReflPass, setSize, update };
}
