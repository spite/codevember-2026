import {
  Scene,
  Mesh,
  InstancedMesh,
  ShaderMaterial,
  SphereGeometry,
  PlaneGeometry,
  BoxGeometry,
  Vector2,
  Vector3,
  Vector4,
  Color,
  Matrix4,
  BackSide,
  BufferGeometry,
  Float32BufferAttribute,
  DataTexture,
  RGBAFormat,
  FloatType,
  NearestFilter,
  PerspectiveCamera,
  WebGLRenderTarget,
  HalfFloatType,
  LinearFilter,
  LinearMipmapLinearFilter,
} from "three";
import { depthLayerUniforms, sceneDistanceGLSL } from "./depthLayer.js";

// WORLD 10: MIRROR LIGHT GRID
// A light installation on a black reflecting plain: extruded arch frames with recessed light blades, monoliths with
// light slits, hovering light bars. Every blade is an analytic line light on the floor and casings, and glows in a
// low height haze. Components and the floor (still water, polished tiles, flooded tiles, steel) combine per variation.
// ---------------------------------------------------------------------------
const FLOOR_Y = -7.5;
const SPAN = 476;
const Z_MIN = -452;
const MAX_ARCH = 28;
const MAX_MONO = 32;
const MAX_BAR = 16;
const MAX_SEG = MAX_MONO + MAX_BAR;
const TEX_W = 64;

// Outline half-size, corner radius, centre height, rotation; the camera flies at y ≈ 1–3.5, |x| < 10
const ARCH_SHAPES = {
  halo: { bx: 18, by: 18, r: 18, cy: 1.5, rot: 0 },
  gate: { bx: 13.5, by: 22, r: 2.2, cy: 12.5, rot: 0 },
  vault: { bx: 24, by: 15, r: 9, cy: 5.5, rot: 0 },
  diamond: { bx: 17, by: 17, r: 0.5, cy: 2.0, rot: Math.PI / 4 },
};
const SHAPE_NAMES = Object.keys(ARCH_SHAPES);

// Emitters come up from dark over the far end of the loop, so nothing switches on where it wraps
function farRamp(z) {
  const t = Math.min(1, Math.max(0, (z - Z_MIN) / 110));
  return t * t * (3 - 2 * t);
}

function wrapZ(z) {
  return ((((z - Z_MIN) % SPAN) + SPAN) % SPAN) + Z_MIN;
}

// Outline of a rotated rounded rectangle, counter-clockwise: points and outward normals
function sampleOutline({ bx, by, r, rot }) {
  const pts = [];
  const corners = [
    [bx - r, -(by - r), -Math.PI / 2],
    [bx - r, by - r, 0],
    [-(bx - r), by - r, Math.PI / 2],
    [-(bx - r), -(by - r), Math.PI],
  ];
  const c = Math.cos(rot), s = Math.sin(rot);
  for (const [cx, cy, a0] of corners) {
    const steps = Math.max(2, Math.ceil(18 * Math.sqrt(r / 18)));
    for (let k = 0; k <= steps; k++) {
      const a = a0 + (k / steps) * (Math.PI / 2);
      const nx = Math.cos(a), ny = Math.sin(a);
      const px = cx + nx * r, py = cy + ny * r;
      pts.push({ x: c * px - s * py, y: s * px + c * py, nx: c * nx - s * ny, ny: s * nx + c * ny });
    }
  }
  return pts;
}

// Sweeps the casing profile along the outline. Profile (u outward from the opening, v along z), counter-clockwise,
// with a recessed light channel on the inner face
function buildArchGeometry(shape) {
  const T = 1.35, D = 2.3, b = 0.1, g = 0.24, c = 0.36;
  const prof = [
    [b, -D / 2], [T - b, -D / 2], [T, -D / 2 + b], [T, D / 2 - b], [T - b, D / 2], [b, D / 2], [0, D / 2 - b],
    [0, c], [g, c], [g, -c], [0, -c], [0, -D / 2 + b],
  ];
  // Emission per profile vertex (channel floor = blade, walls catch its light)
  const emitAt = (i) => (i === 8 || i === 9 ? 1 : i === 7 || i === 10 ? 0.04 : 0);
  const outline = sampleOutline(shape);
  const pos = [], nrm = [], emit = [], prv = [];
  const P = (o, u, v) => [o.x + o.nx * u, o.y + o.ny * u, v];
  for (let e = 0; e < prof.length; e++) {
    const e1 = (e + 1) % prof.length;
    const [u0, v0] = prof[e], [u1, v1] = prof[e1];
    const du = u1 - u0, dv = v1 - v0;
    const l = Math.hypot(du, dv);
    const pu = dv / l, pv = -du / l;
    const blade = e === 8;
    for (let i = 0; i < outline.length; i++) {
      const oa = outline[i], ob = outline[(i + 1) % outline.length];
      const a0 = P(oa, u0, v0), a1 = P(oa, u1, v1), b0 = P(ob, u0, v0), b1 = P(ob, u1, v1);
      const na = [oa.nx * pu, oa.ny * pu, pv], nb = [ob.nx * pu, ob.ny * pu, pv];
      const quad = [[a0, na, emitAt(e), v0], [a1, na, emitAt(e1), v1], [b1, nb, emitAt(e1), v1], [b0, nb, emitAt(e), v0]];
      // Wind each quad so its face normal agrees with the profile normal
      const ux = a1[0] - a0[0], uy = a1[1] - a0[1], uz = a1[2] - a0[2];
      const wx = b0[0] - a0[0], wy = b0[1] - a0[1], wz = b0[2] - a0[2];
      const cx = uy * wz - uz * wy, cy = uz * wx - ux * wz, cz = ux * wy - uy * wx;
      const flip = cx * na[0] + cy * na[1] + cz * na[2] > 0;
      const tri = flip ? [0, 2, 1, 0, 3, 2] : [0, 1, 2, 0, 2, 3];
      for (const k of tri) {
        const q = quad[k];
        pos.push(...q[0]);
        nrm.push(...q[1]);
        emit.push(blade ? 1 : q[2]);
        prv.push(blade ? q[3] / c : 0);
      }
    }
  }
  const geo = new BufferGeometry();
  geo.setAttribute("position", new Float32BufferAttribute(pos, 3));
  geo.setAttribute("normal", new Float32BufferAttribute(nrm, 3));
  geo.setAttribute("aEmit", new Float32BufferAttribute(emit, 1));
  geo.setAttribute("aProf", new Float32BufferAttribute(prv, 1));

  // Where the inner face meets the floor (right side), for blades that run under the water line
  const yF = FLOOR_Y - shape.cy;
  let water = { x: shape.bx, nx: 1, ny: 0 };
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i], q = outline[(i + 1) % outline.length];
    if ((a.y - yF) * (q.y - yF) <= 0 && a.x + q.x > 0 && a.y !== q.y) {
      const t = (yF - a.y) / (q.y - a.y);
      water = { x: a.x + (q.x - a.x) * t, nx: a.nx + (q.nx - a.nx) * t, ny: a.ny + (q.ny - a.ny) * t };
      break;
    }
  }
  return { geo, water };
}

const COMMON_GLSL = /* glsl */ `
  #define FLOOR_Y ${FLOOR_Y.toFixed(2)}
  uniform sampler2D uEmitTex;
  uniform int uNA;
  uniform int uNS;
  uniform vec4 uArchShape;
  uniform vec4 uArchWater;
  uniform vec3 uLightPrimary;
  uniform vec3 uLightAccent;
  uniform vec3 uFogCol;
  uniform vec4 uFog;
  uniform vec2 uFarFade;
  uniform vec3 uAmbSky;
  uniform vec3 uAmbGround;
  uniform vec3 uPortalPos;
  uniform vec3 uPortalCol;
  uniform float uPortalOpen;

  vec2 rot2(vec2 p, float a) {
    float c = cos(a), s = sin(a);
    return vec2(c * p.x - s * p.y, s * p.x + c * p.y);
  }

  // Closest point on the arch's inner outline to q (relative to the arch centre), and the outward normal there
  vec2 archClosest(vec2 q, out vec2 n) {
    vec2 p = rot2(q, -uArchWater.w);
    vec2 b = uArchShape.xy;
    float r = uArchShape.z;
    vec2 s = vec2(p.x < 0.0 ? -1.0 : 1.0, p.y < 0.0 ? -1.0 : 1.0);
    vec2 a = abs(p);
    vec2 k = a - (b - r);
    vec2 c;
    if (k.x > 0.0 && k.y > 0.0) { n = normalize(k); c = (b - r) + n * r; }
    else if (k.x > k.y) { n = vec2(1.0, 0.0); c = vec2(b.x, min(a.y, b.y - r)); }
    else { n = vec2(0.0, 1.0); c = vec2(min(a.x, b.x - r), b.y); }
    n = rot2(n * s, uArchWater.w);
    return rot2(c * s, uArchWater.w);
  }

  vec3 emitterColor(float m) { return mix(uLightPrimary, uLightAccent, m); }

  vec3 finite(vec3 c) { return any(isnan(c)) || any(isinf(c)) ? vec3(0.0) : clamp(c, vec3(0.0), vec3(6e4)); }

  // Light from an emitting strip C0 + dir * t, t in [t0, t1], integrated over the angle it spans from P, so a strip
  // that runs into the floor lights the floor around its foot. Parts under the floor are cut off
  void addStrip(inout vec3 diff, inout vec3 spec, vec3 P, vec3 N, vec3 V, float shin,
                vec3 C0, vec3 dir, float t0, float t1, vec3 emitN, vec3 radiance, float width) {
    float tf = dot(P - C0, dir);
    vec3 foot = C0 + dir * tf;
    float dp = max(length(P - foot), 0.12);
    float pa = atan((t0 - tf) / dp), pb = atan((t1 - tf) / dp);
    float dphi = (pb - pa) * 0.2;
    float sum = 0.0, ssum = 0.0;
    for (int k = 0; k < 5; k++) {
      vec3 S = foot + dir * (dp * tan(pa + dphi * (float(k) + 0.5)));
      vec3 L = S - P;
      float ls = length(L);
      if (S.y < FLOOR_Y || ls < 1e-3) continue;
      L /= ls;
      float w = max(dot(N, L), 0.0) * max(dot(-L, emitN), 0.0);
      sum += w;
      if (shin > 0.0) ssum += w * pow(max(dot(N, normalize(L + V + vec3(0.0, 1e-4, 0.0))), 0.0), shin);
    }
    float k = width * abs(dphi) / dp;
    diff += radiance * (k * sum);
    spec += radiance * (k * ssum * (shin + 8.0) * 0.0398);
  }

  void gatherLights(vec3 P, vec3 N, vec3 V, float shin, int skipArch, inout vec3 diff, inout vec3 spec) {
    for (int i = 0; i < ${MAX_ARCH}; i++) {
      if (i >= uNA) break;
      vec4 a = texelFetch(uEmitTex, ivec2(i, 0), 0);
      if (i == skipArch || abs(P.z - a.x) > 90.0 || a.y <= 0.0) continue;
      vec3 rad = emitterColor(a.z) * a.y;
      vec2 n;
      vec2 c = archClosest(P.xy - vec2(0.0, uArchShape.w), n);
      vec3 C = vec3(c.x, c.y + uArchShape.w, a.x);
      if (C.y < FLOOR_Y + 0.05) {
        // The nearest stretch is under the floor: the blade rises out of it on either side
        vec2 wn = normalize(uArchWater.yz);
        vec2 up = vec2(-wn.y, wn.x);
        up *= sign(up.y + 1e-4);
        addStrip(diff, spec, P, N, V, shin, vec3(uArchWater.x, FLOOR_Y, a.x), vec3(up, 0.0), 0.0, 10.0, -vec3(wn, 0.0), rad, 0.72);
        addStrip(diff, spec, P, N, V, shin, vec3(-uArchWater.x, FLOOR_Y, a.x), vec3(-up.x, up.y, 0.0), 0.0, 10.0, -vec3(-wn.x, wn.y, 0.0), rad, 0.72);
      } else {
        addStrip(diff, spec, P, N, V, shin, C, vec3(-n.y, n.x, 0.0), -8.0, 8.0, -vec3(n, 0.0), rad, 0.72);
      }
    }
    for (int i = 0; i < ${MAX_SEG}; i++) {
      if (i >= uNS) break;
      vec4 A = texelFetch(uEmitTex, ivec2(i, 1), 0);
      if (A.w <= 0.0 || abs(P.z - A.z) > 90.0) continue;
      vec4 B = texelFetch(uEmitTex, ivec2(i, 2), 0);
      vec4 M = texelFetch(uEmitTex, ivec2(i, 3), 0);
      vec3 ab = B.xyz - A.xyz;
      float len = length(ab);
      vec3 en = B.w > 1.5 ? vec3(0.0, -1.0, 0.0) : vec3(B.w, 0.0, 0.0);
      addStrip(diff, spec, P, N, V, shin, A.xyz, ab / len, 0.0, len, en, emitterColor(M.x) * A.w, M.y);
    }
  }

  void addPortalLight(inout vec3 diff, inout vec3 spec, vec3 P, vec3 N, vec3 V, float shin) {
    if (uPortalOpen < 0.01) return;
    vec3 L = uPortalPos - P;
    float d = length(L);
    L /= max(d, 1e-4);
    float ndl = max(dot(N, L), 0.0);
    vec3 E = uPortalCol * (uPortalOpen * 9000.0 / (d * d + 900.0)) * ndl;
    diff += E;
    if (shin > 0.0) spec += E * pow(max(dot(N, normalize(L + V + vec3(0.0, 1e-4, 0.0))), 0.0), shin) * (shin + 8.0) * 0.0398;
  }

  float fogOptical(vec3 a, vec3 b) {
    float L = length(b - a);
    float ya = max(a.y - FLOOR_Y, 0.0), yb = max(b.y - FLOOR_Y, 0.0);
    float dy = yb - ya;
    float hz = abs(dy) < 1e-3 ? exp(-ya / uFog.y) : uFog.y * (exp(-ya / uFog.y) - exp(-yb / uFog.y)) / dy;
    return L * (uFog.z + uFog.x * hz);
  }

  uniform vec3 uSkyZenith;
  uniform vec3 uSkyGlow;
  uniform vec3 uGlowDir;

  // Sky without stars: the fog colour at the horizon up to the zenith, plus the low afterglow
  vec3 skyColor(vec3 d) {
    float e = max(d.y, 0.0);
    vec3 col = mix(uFogCol, uSkyZenith, pow(smoothstep(0.0, 0.55, e), 0.6));
    float g = max(dot(normalize(vec3(d.x, 0.0, d.z) + 1e-5), uGlowDir), 0.0);
    return col + uSkyGlow * pow(g, 3.0) * exp(-e * 9.0);
  }

  // Mirror pass only (eye under the floor): alpha carries 1 / the distance from the floor to P along the ray, so its
  // blurred mips average toward near things instead of being swamped by the sky's distance
  float reflAlpha(vec3 P) {
    vec3 o = cameraPosition;
    if (o.y >= FLOOR_Y) return 1.0;
    return 1.0 / max(length(P - mix(o, P, clamp((FLOOR_Y - o.y) / max(P.y - o.y, 1e-3), 0.0, 1.0))), 0.5);
  }

  float farFade(vec3 P) { return 1.0 - smoothstep(uFarFade.x, uFarFade.y, length(P.xz - cameraPosition.xz)); }

  // Fog from the eye to P; in the reflection pass (eye under the floor) it starts where the ray leaves the floor
  vec3 applyFog(vec3 col, vec3 P) {
    vec3 o = cameraPosition;
    if (o.y < FLOOR_Y) o = mix(o, P, clamp((FLOOR_Y - o.y) / max(P.y - o.y, 1e-3), 0.0, 1.0));
    vec3 fogged = mix(uFogCol, col, exp(-fogOptical(o, P)));
    // Past the drawing distance everything dissolves into the sky behind it, not into a flat fog colour
    return mix(skyColor(normalize(P - cameraPosition)), fogged, farFade(P));
  }

  float gHash(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }
  float gNoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(gHash(i), gHash(i + vec2(1.0, 0.0)), f.x), mix(gHash(i + vec2(0.0, 1.0)), gHash(i + 1.0), f.x), f.y);
  }
`;

// Casing shading shared by arches, monoliths and bars: dark anodised metal or concrete
const CASING_GLSL = /* glsl */ `
  uniform vec3 uCasingCol;
  uniform float uCasingSpec;
  uniform float uCasingShin;
  vec3 shadeCasing(vec3 P, vec3 N, vec3 albedo, float cavity, int skipArch) {
    vec3 V = normalize(cameraPosition - P);
    vec3 diff = vec3(0.0), spec = vec3(0.0);
    gatherLights(P, N, V, uCasingShin, skipArch, diff, spec);
    addPortalLight(diff, spec, P, N, V, uCasingShin);
    vec3 amb = mix(uAmbGround, uAmbSky, N.y * 0.5 + 0.5);
    float fres = pow(clamp(1.0 - dot(N, V), 0.0, 1.0), 5.0);
    vec3 col = albedo * (diff * 0.3183 + amb) * cavity;
    col += spec * (uCasingSpec + (1.0 - uCasingSpec) * fres) * cavity;
    col += uFogCol * fres * 0.35 * cavity;
    return col;
  }
`;

export function createMirrorGridWorld(createStreakField) {
  const scene = new Scene();
  const lateScene = new Scene();

  // Per-frame emitter table: row 0 arches, rows 1–3 line lights, rows 4–5 monoliths, rows 6–7 bars
  const emitData = new Float32Array(TEX_W * 8 * 4);
  const emitTex = new DataTexture(emitData, TEX_W, 8, RGBAFormat, FloatType);
  emitTex.minFilter = emitTex.magFilter = NearestFilter;
  emitTex.generateMipmaps = false;
  emitTex.needsUpdate = true;
  const texel = (x, y) => (y * TEX_W + x) * 4;

  const U = {
    uEmitTex: { value: emitTex },
    uNA: { value: 0 },
    uNS: { value: 0 },
    uArchShape: { value: new Vector4(18, 18, 18, 1.5) },
    uArchWater: { value: new Vector4(15, 1, 0, 0) },
    uLightPrimary: { value: new Color(0.18, 0.88, 1.45) },
    uLightAccent: { value: new Color(1.55, 0.78, 0.22) },
    uFogCol: { value: new Color(0.03, 0.09, 0.16) },
    uFog: { value: new Vector4(0.012, 6, 0.0016, 0) },
    uFarFade: { value: new Vector2(250, 440) },
    uAmbSky: { value: new Color() },
    uAmbGround: { value: new Color() },
    uPortalPos: { value: new Vector3(0, 0, -290) },
    uPortalCol: { value: new Color(1.5, 0.8, 0.3) },
    uPortalOpen: { value: 0 },
    uCasingCol: { value: new Color(0.05, 0.055, 0.065) },
    uCasingSpec: { value: 0.2 },
    uCasingShin: { value: 28 },
    uTime: { value: 0 },
    uSkyZenith: { value: new Color(0.005, 0.008, 0.018) },
    uSkyGlow: { value: new Color(0.1, 0.12, 0.2) },
    uGlowDir: { value: new Vector3(0, 0, -1) },
  };

  // 1. Sky: zenith to the fog colour at the horizon, a low afterglow, sparse stars
  const skyMat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      ...U,
      uStars: { value: 1 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = position;
        vec4 clip = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position = clip.xyww;
      }
    `,
    fragmentShader: /* glsl */ `
      ${COMMON_GLSL}
      uniform float uTime;
      uniform float uStars;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        float e = max(d.y, 0.0);
        vec3 col = skyColor(d);
        vec2 suv = vec2(atan(d.x, -d.z), asin(clamp(e, 0.0, 1.0))) * 160.0;
        vec2 sc = floor(suv);
        float sh = gHash(sc);
        if (sh > 0.985) {
          float br = smoothstep(0.32, 0.0, length(fract(suv) - 0.5)) * smoothstep(0.05, 0.3, e);
          col += vec3(0.8, 0.88, 1.0) * br * (0.4 + 0.6 * gHash(sc + 3.1)) * uStars * 0.6;
        }
        if (uPortalOpen > 0.005) {
          float pa = max(dot(d, normalize(uPortalPos - cameraPosition)), 0.0);
          col += uPortalCol * (0.25 * pow(pa, 14.0) + 0.6 * pow(pa, 90.0)) * min(uPortalOpen, 1.5);
        }
        gl_FragColor = vec4(col, cameraPosition.y < FLOOR_Y ? 1.0 / 900.0 : 1.0);
      }
    `,
  });
  const sky = new Mesh(new SphereGeometry(660, 48, 24), skyMat);
  sky.renderOrder = 5;
  sky.frustumCulled = false;
  scene.add(sky);

  // 2. Arches
  const archGeos = {};
  for (const name of SHAPE_NAMES) archGeos[name] = buildArchGeometry(ARCH_SHAPES[name]);
  const archMat = new ShaderMaterial({
    uniforms: { ...U, uBladeGain: { value: 1 } },
    vertexShader: /* glsl */ `
      attribute float aEmit;
      attribute float aProf;
      uniform sampler2D uEmitTex;
      uniform vec4 uArchShape;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying float vEmit;
      varying float vProf;
      varying vec4 vArch;
      flat varying int vId;
      void main() {
        vec4 a = texelFetch(uEmitTex, ivec2(gl_InstanceID, 0), 0);
        vec3 wp = vec3(position.x, position.y + uArchShape.w, position.z + a.x);
        vWorldPos = wp;
        vNormal = normal;
        vEmit = aEmit;
        vProf = aProf;
        vArch = a;
        vId = gl_InstanceID;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${COMMON_GLSL}
      ${CASING_GLSL}
      uniform float uBladeGain;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying float vEmit;
      varying float vProf;
      varying vec4 vArch;
      flat varying int vId;
      void main() {
        if (vWorldPos.y < FLOOR_Y) discard;
        vec3 N = normalize(vNormal);
        vec3 P = vWorldPos;
        // Faint brushed grain along the frame
        float grain = 0.85 + 0.3 * gNoise(vec2(dot(P.xy, vec2(0.7, 0.7)) * 6.0, P.z * 30.0));
        // Waterline: wet, darker casing just above the floor
        float wet = 1.0 - smoothstep(0.0, 0.5, P.y - FLOOR_Y);
        vec3 col = shadeCasing(P, N, uCasingCol * grain * (1.0 - 0.5 * wet), 1.0, vId);
        vec3 rad = emitterColor(vArch.z) * vArch.y;
        // Varyings extrapolate past thin, distant strips: keep the falloff in range
        float diffuser = vEmit > 0.99 ? 1.0 - 0.35 * min(vProf * vProf, 1.0) : clamp(vEmit, 0.0, 1.0);
        col += rad * diffuser * uBladeGain;
        gl_FragColor = vec4(finite(applyFog(col, P)), reflAlpha(P));
      }
    `,
  });
  const archMesh = new InstancedMesh(archGeos.halo.geo, archMat, MAX_ARCH);
  archMesh.frustumCulled = false;
  archMesh.renderOrder = 3;
  scene.add(archMesh);

  // 3. Monoliths: slabs broadside to the corridor, a light slit up the face that looks at it
  const monoGeo = new BoxGeometry(1, 1, 1);
  monoGeo.translate(0, 0.5, 0);
  const monoMat = new ShaderMaterial({
    uniforms: { ...U },
    vertexShader: /* glsl */ `
      uniform sampler2D uEmitTex;
      varying vec3 vWorldPos;
      varying vec3 vLocal;
      varying vec3 vNormal;
      varying vec4 vA;
      varying vec4 vB;
      void main() {
        vec4 a = texelFetch(uEmitTex, ivec2(gl_InstanceID, 4), 0);
        vec4 b = texelFetch(uEmitTex, ivec2(gl_InstanceID, 5), 0);
        vec3 wp = vec3(a.x + position.x * a.z, FLOOR_Y_V + position.y * a.w, a.y + position.z * b.x);
        vWorldPos = wp;
        vLocal = position;
        vNormal = normal;
        vA = a;
        vB = b;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `.replace("FLOOR_Y_V", FLOOR_Y.toFixed(2)),
    fragmentShader: /* glsl */ `
      ${COMMON_GLSL}
      ${CASING_GLSL}
      varying vec3 vWorldPos;
      varying vec3 vLocal;
      varying vec3 vNormal;
      varying vec4 vA;
      varying vec4 vB;
      void main() {
        if (vWorldPos.y < FLOOR_Y) discard;
        vec3 N = normalize(vNormal);
        vec3 P = vWorldPos;
        float h = vA.w, depth = vB.x;
        // Panel seams: courses every 3.2 m, joints every ~2.4 m along the broad faces
        float yM = vLocal.y * h;
        float zM = vLocal.z * depth;
        float fy = abs(fract(yM / 3.2 + vB.y) - 0.5) * 3.2;
        float fz = abs(fract(zM / 2.4 + 0.5) - 0.5) * 2.4;
        float seamY = 1.0 - smoothstep(0.01, 0.03 + fwidth(yM), fy);
        float seamZ = abs(N.x) > 0.5 ? 1.0 - smoothstep(0.01, 0.03 + fwidth(zM), fz) : 0.0;
        float seam = max(seamY, seamZ);
        float tone = 0.8 + 0.4 * gHash(vec2(floor(yM / 3.2 + vB.y), floor(zM / 2.4 + 0.5) + vB.y * 13.0));
        float facing = step(0.5, -N.x * sign(vA.x));
        float slitW = 0.16;
        float slit = facing * (1.0 - smoothstep(slitW, slitW + fwidth(zM) + 0.01, abs(zM)))
          * step(vLocal.y, 0.95);
        float near = facing * exp(-max(abs(zM) - slitW, 0.0) * 3.0) * step(vLocal.y, 0.95);
        vec3 alb = uCasingCol * tone * (1.0 - 0.6 * seam);
        vec3 col = shadeCasing(P, N, alb, 1.0 - 0.5 * seam, -1);
        vec3 rad = emitterColor(vB.w) * vB.z;
        col += rad * (slit + near * 0.05 * (1.0 - slit));
        gl_FragColor = vec4(finite(applyFog(col, P)), reflAlpha(P));
      }
    `,
  });
  const monoMesh = new InstancedMesh(monoGeo, monoMat, MAX_MONO);
  monoMesh.frustumCulled = false;
  monoMesh.renderOrder = 3;
  scene.add(monoMesh);

  // 4. Hovering light bars across the corridor, lit underside
  const barGeo = new BoxGeometry(1, 0.55, 0.9);
  const barMat = new ShaderMaterial({
    uniforms: { ...U },
    vertexShader: /* glsl */ `
      uniform sampler2D uEmitTex;
      varying vec3 vWorldPos;
      varying vec3 vLocal;
      varying vec3 vNormal;
      varying vec4 vA;
      varying vec4 vB;
      void main() {
        vec4 a = texelFetch(uEmitTex, ivec2(gl_InstanceID, 6), 0);
        vec4 b = texelFetch(uEmitTex, ivec2(gl_InstanceID, 7), 0);
        vec3 wp = vec3(position.x * a.z * 2.0, a.y + position.y, a.x + position.z);
        vWorldPos = wp;
        vLocal = position;
        vNormal = normal;
        vA = a;
        vB = b;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${COMMON_GLSL}
      ${CASING_GLSL}
      varying vec3 vWorldPos;
      varying vec3 vLocal;
      varying vec3 vNormal;
      varying vec4 vA;
      varying vec4 vB;
      void main() {
        vec3 N = normalize(vNormal);
        vec3 P = vWorldPos;
        float under = step(0.5, -N.y);
        float xM = (0.5 - abs(vLocal.x)) * vA.z * 2.0;
        float strip = under * smoothstep(0.1, 0.16, xM) * (1.0 - smoothstep(0.24, 0.3, abs(vLocal.z)));
        vec3 col = shadeCasing(P, N, uCasingCol, 1.0, -1);
        vec3 rad = emitterColor(vB.x) * vA.w;
        col += rad * strip * (1.0 - 0.3 * min(pow(abs(vLocal.z) / 0.3, 2.0), 1.0));
        gl_FragColor = vec4(finite(applyFog(col, P)), reflAlpha(P));
      }
    `,
  });
  const barMesh = new InstancedMesh(barGeo, barMat, MAX_BAR);
  barMesh.frustumCulled = false;
  barMesh.renderOrder = 3;
  scene.add(barMesh);

  // 5. Floor with a planar reflection blurred by roughness and distance to what it reflects
  const makeReflTarget = () => new WebGLRenderTarget(640, 360, {
    type: HalfFloatType,
    minFilter: LinearMipmapLinearFilter,
    magFilter: LinearFilter,
    generateMipmaps: true,
    depthBuffer: true,
    stencilBuffer: false,
    samples: 4,
  });
  const rtRefl = makeReflTarget();
  const rtNextRefl = new WebGLRenderTarget(640, 360, { type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter, depthBuffer: true });
  const reflCamera = new PerspectiveCamera(62, 16 / 9, 0.25, 1600);
  const reflFwd = new Vector3();
  const reflUp = new Vector3();
  const reflTarget = new Vector3();
  const reflProj = new Vector3();
  const prevClearCol = new Color();

  const floorGeo = new PlaneGeometry(940, 640, 1, 1);
  floorGeo.rotateX(-Math.PI / 2);
  floorGeo.translate(0, 0, -290);
  const floorMat = new ShaderMaterial({
    uniforms: {
      ...U,
      uTravelZ: { value: 0 },
      uReflMap: { value: rtRefl.texture },
      uReflVP: { value: new Matrix4() },
      uReflH: { value: 360 },
      uReflMaxLod: { value: 6 },
      uTanHalf: { value: 0.6 },
      uHasRefl: { value: 0 },
      uFloorMode: { value: 0 },
      uRough: { value: 0.05 },
      uF0: { value: new Color(0.02, 0.02, 0.02) },
      uAlbedo: { value: new Color(0.02, 0.02, 0.025) },
      uTileSize: { value: 4 },
      uRipple: { value: 1 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() {
        vec3 p = position;
        p.y = ${FLOOR_Y.toFixed(2)};
        vWorldPos = p;
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${COMMON_GLSL}
      uniform float uTime;
      uniform float uTravelZ;
      uniform sampler2D uReflMap;
      uniform mat4 uReflVP;
      uniform float uReflH;
      uniform float uReflMaxLod;
      uniform float uTanHalf;
      uniform float uHasRefl;
      uniform int uFloorMode;
      uniform float uRough;
      uniform vec3 uF0;
      uniform vec3 uAlbedo;
      uniform float uTileSize;
      uniform float uRipple;
      varying vec3 vWorldPos;

      // Slow swells on still water
      vec2 swell(vec2 w, float t) {
        vec2 g = vec2(0.0);
        vec2 d1 = vec2(0.8, 0.6), d2 = vec2(-0.5, 0.86), d3 = vec2(0.2, -0.98), d4 = vec2(-0.93, -0.37);
        g += d1 * cos(dot(w, d1) * 0.19 + t * 0.55) * 0.010;
        g += d2 * cos(dot(w, d2) * 0.33 + t * 0.85) * 0.007;
        g += d3 * cos(dot(w, d3) * 0.71 + t * 1.30) * 0.004;
        g += d4 * cos(dot(w, d4) * 1.37 + t * 1.90) * 0.0022;
        return g;
      }

      // Cubic B-spline lookup of one mip level (4 bilinear taps), so the blurred levels don't show their texels
      vec3 mipCubic(vec2 uv, int lv) {
        vec2 res = vec2(textureSize(uReflMap, lv));
        vec2 st = uv * res - 0.5;
        vec2 i = floor(st);
        vec2 f = st - i;
        vec2 f2 = f * f, f3 = f2 * f;
        vec2 w0 = (-f3 + 3.0 * f2 - 3.0 * f + 1.0) / 6.0;
        vec2 w1 = (3.0 * f3 - 6.0 * f2 + 4.0) / 6.0;
        vec2 w2 = (-3.0 * f3 + 3.0 * f2 + 3.0 * f + 1.0) / 6.0;
        vec2 w3 = f3 / 6.0;
        vec2 g0 = w0 + w1, g1 = w2 + w3;
        vec2 h0 = (i - 0.5 + w1 / g0) / res;
        vec2 h1 = (i + 1.5 + w3 / g1) / res;
        float l = float(lv);
        return g0.y * (g0.x * textureLod(uReflMap, vec2(h0.x, h0.y), l).rgb + g1.x * textureLod(uReflMap, vec2(h1.x, h0.y), l).rgb)
             + g1.y * (g0.x * textureLod(uReflMap, vec2(h0.x, h1.y), l).rgb + g1.x * textureLod(uReflMap, vec2(h1.x, h1.y), l).rgb);
      }

      vec3 reflCubic(vec2 uv, float lod) {
        lod = clamp(lod, 0.0, uReflMaxLod);
        int l0 = int(floor(lod));
        float t = lod - float(l0);
        if (lod < 0.5) return textureLod(uReflMap, uv, 0.0).rgb;
        vec3 a = mipCubic(uv, l0);
        return t < 0.01 ? a : mix(a, mipCubic(uv, l0 + 1), t);
      }

      // Glossy lookup stretched along the screen's vertical, as reflections on a floor are
      vec3 sampleRefl(vec2 uv, float lod, float ry) {
        if (lod < 0.5) return textureLod(uReflMap, uv, 0.0).rgb;
        return reflCubic(uv, lod) * 0.5
          + reflCubic(clamp(uv + vec2(0.0, ry * 0.6), 0.001, 0.999), lod) * 0.25
          + reflCubic(clamp(uv - vec2(0.0, ry * 0.6), 0.001, 0.999), lod) * 0.25;
      }

      void main() {
        vec3 P = vWorldPos;
        vec2 w = vec2(P.x, P.z - uTravelZ);
        vec3 V = cameraPosition - P;
        float camDist = length(V);
        V /= camDist;
        float rough = uRough;
        vec3 albedo = uAlbedo;
        vec3 F0 = uF0;
        vec3 N = vec3(0.0, 1.0, 0.0);
        vec3 Nr = N;
        float cavity = 1.0;
        float farAA = 1.0 - smoothstep(60.0, 220.0, camDist);

        if (uFloorMode == 0) {
          vec2 g = swell(w, uTime) * uRipple * (0.15 + 0.85 * farAA);
          N = normalize(vec3(-g.x, 1.0, -g.y));
          Nr = N;
        } else {
          vec2 cell = w / uTileSize;
          vec2 id = floor(cell);
          vec2 f = fract(cell) - 0.5;
          float h = gHash(id);
          rough = clamp(uRough * (0.6 + 0.8 * h), 0.015, 1.0);
          albedo *= 0.8 + 0.4 * gHash(id + 7.13);
          // Each tile sits a hair off level, so the reflection breaks slightly at the joints
          vec2 tilt = (vec2(gHash(id + 1.7), gHash(id + 9.1)) - 0.5) * 0.003;
          vec2 eM = (0.5 - abs(f)) * uTileSize;
          float aa = fwidth(w.y) + fwidth(w.x);
          float edge = min(eM.x, eM.y);
          float groove = (1.0 - smoothstep(0.018, 0.035 + aa, edge)) * (1.0 - smoothstep(0.6, 2.0, aa / 0.05));
          // Bevelled tile edges catch the blades
          vec2 bev = (1.0 - smoothstep(0.0, 0.07 + aa, eM)) * sign(f) * 0.6 * farAA;
          // Bevels shade the edge but don't bend the reflected ray, which would scatter it into sparkles
          N = normalize(vec3(tilt.x + bev.x, 1.0, tilt.y + bev.y));
          Nr = normalize(vec3(tilt.x, 1.0, tilt.y));
          cavity = 1.0 - 0.85 * groove;
          if (uFloorMode == 2) {
            // Standing water in the low spots
            float m = gNoise(w * 0.045) * 0.65 + gNoise(w * 0.13 + 3.1) * 0.35;
            float wet = smoothstep(0.5, 0.56, m);
            vec2 g = swell(w * 1.6, uTime * 1.3) * 0.5 * farAA;
            vec3 Nw = normalize(vec3(-g.x, 1.0, -g.y));
            N = normalize(mix(N, Nw, wet));
            Nr = normalize(mix(Nr, Nw, wet));
            rough = mix(rough, 0.012, wet);
            albedo *= 1.0 - 0.6 * wet;
            cavity = mix(cavity, 1.0, wet);
            F0 = mix(F0, vec3(0.02), wet);
          }
        }

        float ndv = clamp(dot(N, V), 1e-3, 1.0);
        vec3 refl = uFogCol;
        if (uHasRefl > 0.5) {
          vec4 rc = uReflVP * vec4(P, 1.0);
          vec2 uv0 = rc.xy / rc.w * 0.5 + 0.5;
          // Distance to what is reflected, from a coarse mip so the blur doesn't flip at silhouettes
          float invD = textureLod(uReflMap, clamp(uv0, 0.001, 0.999), 3.5).a;
          float dHit = invD > 1.0 / 900.0 ? min(1.0 / invD, 900.0) : 900.0;
          // Follow the bumped normal to where the reflected ray lands, then look it up in the mirror view
          vec3 R = reflect(-V, Nr);
          // The bend is capped: a far or mixed distance would throw the lookup onto unrelated parts of the mirror view
          vec4 hc = uReflVP * vec4(P + R * min(dHit, 40.0), 1.0);
          vec4 hf = uReflVP * vec4(P + reflect(-V, vec3(0.0, 1.0, 0.0)) * min(dHit, 40.0), 1.0);
          vec2 uv = hc.w > 0.0 && hf.w > 0.0 ? uv0 + (hc.xy / hc.w - hf.xy / hf.w) * 0.5 : uv0;
          float a = rough * rough;
          float rUv = a * 1.4 * dHit / ((camDist + dHit) * 2.0 * uTanHalf);
          float stretch = clamp(0.35 / ndv, 1.0, 6.0);
          // Far off the mirror image is squeezed into a few texels: never sharper than the distance allows
          float lod = max(log2(max(rUv * uReflH, 1.0)), log2(max(camDist / 45.0, 1.0)));
          refl = finite(sampleRefl(clamp(uv, 0.001, 0.999), lod, rUv * stretch));
          // Past the mirror view's edge fall back to the sky
          vec2 edge = min(uv, 1.0 - uv);
          refl = mix(skyColor(reflect(-V, Nr)), refl, smoothstep(0.0, 0.03, min(edge.x, edge.y)));
        }

        vec3 F = F0 + (max(vec3(1.0 - rough), F0) - F0) * pow(1.0 - ndv, 5.0);
        vec3 diff = vec3(0.0), spec = vec3(0.0);
        gatherLights(P, N, V, 0.0, -1, diff, spec);
        addPortalLight(diff, spec, P, N, V, 0.0);
        vec3 col = albedo * (1.0 - F) * (diff * 0.3183 + uAmbSky) * cavity + refl * F * cavity;
        gl_FragColor = vec4(finite(applyFog(col, P)), reflAlpha(P));
      }
    `,
  });
  const floorMesh = new Mesh(floorGeo, floorMat);
  floorMesh.frustumCulled = false;
  floorMesh.renderOrder = 2;
  scene.add(floorMesh);

  // 6. Haze glow: where the view ray passes each blade, light scattered by the low haze, up to the opaque depth
  const hazeMat = new ShaderMaterial({
    uniforms: { ...U, ...depthLayerUniforms, uGlow: { value: 1 }, uPortalNear: { value: 0 } },
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${COMMON_GLSL}
      ${sceneDistanceGLSL}
      uniform float uGlow;
      uniform float uPortalNear;
      varying vec3 vWorld;
      float density(float y) { return uFog.z + uFog.x * exp(-max(y - FLOOR_Y, 0.0) / uFog.y); }
      void main() {
        vec3 ro = cameraPosition;
        vec3 rd = normalize(vWorld - ro);
        float tMax = min(sceneDistance(rd), 700.0);
        vec3 acc = vec3(0.0);
        if (abs(rd.z) > 0.02) {
          for (int i = 0; i < ${MAX_ARCH}; i++) {
            if (i >= uNA) break;
            vec4 a = texelFetch(uEmitTex, ivec2(i, 0), 0);
            float t = (a.x - ro.z) / rd.z;
            if (t <= 0.0 || t > tMax) continue;
            vec3 X = ro + rd * t;
            if (X.y < FLOOR_Y) continue;
            vec2 n;
            vec2 q = X.xy - vec2(0.0, uArchShape.w);
            vec2 c = archClosest(q, n);
            vec2 dv = q - c;
            float h = length(dv) + 0.15;
            float side = dot(dv, n) < 0.0 ? 1.0 : 0.3;
            float T = exp(-fogOptical(ro, X)) * farFade(X);
            acc += emitterColor(a.z) * a.y * (density(X.y) * T * side * 0.18 * asinh(14.0 / h));
          }
        }
        for (int i = 0; i < ${MAX_SEG}; i++) {
          if (i >= uNS) break;
          vec4 A = texelFetch(uEmitTex, ivec2(i, 1), 0);
          if (A.w <= 0.0) continue;
          vec4 B = texelFetch(uEmitTex, ivec2(i, 2), 0);
          vec4 M = texelFetch(uEmitTex, ivec2(i, 3), 0);
          // Closest approach between the view ray and the segment
          vec3 u = B.xyz - A.xyz;
          vec3 w0 = ro - A.xyz;
          float uu = dot(u, u), ud = dot(u, rd), uw = dot(u, w0), dw = dot(rd, w0);
          float den = max(uu - ud * ud, 1e-4);
          float s = clamp((uw - ud * dw) / den, 0.0, 1.0);
          float tc = dot(A.xyz + u * s - ro, rd);
          float t = clamp(tc, 0.0, tMax);
          vec3 X = ro + rd * t;
          vec3 C = A.xyz + u * clamp(dot(X - A.xyz, u) / uu, 0.0, 1.0);
          float h = length(X - C) + 0.15;
          float T = exp(-fogOptical(ro, X)) * farFade(X);
          // Share of the glow along the ray in front of the opaque depth; as a portal plane closes in, only the
          // stretch between the camera and the plane counts, so the haze is gone by the crossing
          float reachHi = atan((tMax - tc) / h) * 0.3183 + 0.5;
          float reach = reachHi - uPortalNear * (0.5 - atan(tc / h) * 0.3183);
          acc += emitterColor(M.x) * A.w * (density(X.y) * T * M.y * 0.25 * asinh(M.z / h)) * reach;
        }
        gl_FragColor = vec4(finite(acc * uGlow), 0.0);
      }
    `,
    side: BackSide,
    depthTest: false,
    depthWrite: false,
  });
  const hazeMesh = new Mesh(new SphereGeometry(40, 24, 12), hazeMat);
  hazeMesh.frustumCulled = false;
  lateScene.add(hazeMesh);

  // 7. Dust motes in the haze
  const motes = createStreakField({
    count: 180,
    rMin: 3.5,
    rMax: 26,
    baseLength: 0.22,
    baseWidth: 0.05,
    goldRatio: 0.5,
    speedScale: 1.0,
  });
  motes.mesh.renderOrder = 4;
  scene.add(motes.mesh);

  // Layout, rebuilt per variation
  const arches = [];
  const monos = [];
  const bars = [];
  let shape = ARCH_SHAPES.halo;
  let emit = 7;
  let sequence = 0;

  function setShape(name) {
    shape = ARCH_SHAPES[name];
    const g = archGeos[name];
    archMesh.geometry = g.geo;
    U.uArchShape.value.set(shape.bx, shape.by, shape.r, shape.cy);
    U.uArchWater.value.set(g.water.x, g.water.nx, g.water.ny, shape.rot);
  }

  function writeEmitters(time, travelZ) {
    const d = emitData;
    const seqZ = Z_MIN + ((time * 34) % 900);
    for (let i = 0; i < arches.length; i++) {
      const a = arches[i];
      const z = wrapZ(a.z + travelZ);
      const seq = sequence * Math.exp(-(((z - seqZ) / 20) ** 2));
      const o = texel(i, 0);
      d[o] = z;
      d[o + 1] = emit * (0.9 + 0.1 * Math.sin(time * 0.4 + a.phase)) * (1 + 0.9 * seq) * farRamp(z);
      d[o + 2] = a.mix;
      d[o + 3] = 0;
    }
    let s = 0;
    for (let i = 0; i < monos.length; i++, s++) {
      const m = monos[i];
      const z = wrapZ(m.z + travelZ);
      let o = texel(i, 4);
      d[o] = m.x; d[o + 1] = z; d[o + 2] = m.w; d[o + 3] = m.h;
      o = texel(i, 5);
      const I = emit * 0.8 * (0.92 + 0.08 * Math.sin(time * 0.3 + m.seed * 6.0)) * farRamp(z);
      d[o] = m.depth; d[o + 1] = m.seed; d[o + 2] = I; d[o + 3] = m.mix;
      const xf = m.x - Math.sign(m.x) * (m.w * 0.5 + 0.02);
      o = texel(s, 1);
      d[o] = xf; d[o + 1] = FLOOR_Y; d[o + 2] = z; d[o + 3] = I;
      o = texel(s, 2);
      d[o] = xf; d[o + 1] = FLOOR_Y + 0.95 * m.h; d[o + 2] = z; d[o + 3] = -Math.sign(m.x);
      o = texel(s, 3);
      d[o] = m.mix; d[o + 1] = 0.32; d[o + 2] = m.h * 0.5; d[o + 3] = 0;
    }
    for (let i = 0; i < bars.length; i++, s++) {
      const b = bars[i];
      const z = wrapZ(b.z + travelZ);
      const I = emit * 0.9 * farRamp(z);
      let o = texel(i, 6);
      d[o] = z; d[o + 1] = b.y; d[o + 2] = b.half; d[o + 3] = I;
      o = texel(i, 7);
      d[o] = b.mix; d[o + 1] = b.seed;
      o = texel(s, 1);
      d[o] = -b.half + 0.15; d[o + 1] = b.y - 0.28; d[o + 2] = z; d[o + 3] = I;
      o = texel(s, 2);
      d[o] = b.half - 0.15; d[o + 1] = b.y - 0.28; d[o + 2] = z; d[o + 3] = 2;
      o = texel(s, 3);
      d[o] = b.mix; d[o + 1] = 0.48; d[o + 2] = b.half; d[o + 3] = 0;
    }
    U.uNA.value = arches.length;
    U.uNS.value = s;
    emitTex.needsUpdate = true;
  }

  return {
    name: "grid",
    label: "Mirror Light Grid",
    portalFloorY: FLOOR_Y,
    scene,
    lateScene,
    applyVariation({ palette, dist }) {
      const col = (v, fb) => (v ? new Color(...v) : fb);
      const fogCol = col(dist.skyHorizon, new Color(0.03, 0.09, 0.16));
      U.uFogCol.value.copy(fogCol);
      U.uSkyZenith.value.copy(col(dist.skyZenith, new Color(0.005, 0.008, 0.018)));
      U.uSkyGlow.value.copy(col(dist.skyGlow, fogCol.clone().multiplyScalar(1.5)));
      const ga = (Math.random() - 0.5) * 1.6;
      U.uGlowDir.value.set(Math.sin(ga), 0, -Math.cos(ga));
      skyMat.uniforms.uStars.value = dist.stars ?? 1;
      U.uLightPrimary.value.copy(col(dist.lightPrimary, palette.secondary.clone()));
      U.uLightAccent.value.copy(col(dist.lightAccent, palette.accent.clone()));
      U.uCasingCol.value.copy(col(dist.metalCol, new Color(0.05, 0.055, 0.065)));
      U.uCasingSpec.value = dist.casingSpec ?? 0.2;
      U.uCasingShin.value = dist.casingShin ?? 28;
      U.uAmbSky.value.copy(fogCol).multiplyScalar(0.5).add(U.uSkyZenith.value);
      const haze = (dist.haze ?? 1) * (0.75 + Math.random() * 0.5);
      U.uFog.value.set(0.016 * haze, 5 + Math.random() * 4, 0.0018 + 0.001 * haze, 0);
      emit = (dist.emit ?? 7) * (0.85 + Math.random() * 0.3);
      // Underneath, the glossy floor bounces the strips' light back up
      U.uAmbGround.value.copy(U.uLightPrimary.value).multiplyScalar(emit * 0.006).add(fogCol.clone().multiplyScalar(0.15));
      sequence = Math.random() < (dist.sequence ?? 0.5) ? 1 : 0;

      floorMat.uniforms.uFloorMode.value = dist.floor ?? 0;
      floorMat.uniforms.uRough.value = Math.min(0.8, (dist.floorRough ?? 0.05) * (0.7 + Math.random() * 0.6));
      floorMat.uniforms.uF0.value.setScalar(dist.floorF0 ?? 0.03).multiply(col(dist.floorTint3, new Color(1, 1, 1)));
      floorMat.uniforms.uAlbedo.value.copy(col(dist.floorTint, new Color(0.012, 0.014, 0.018)));
      floorMat.uniforms.uTileSize.value = (dist.tile ?? 4) * (0.8 + Math.random() * 0.4);
      floorMat.uniforms.uRipple.value = 0.6 + Math.random() * 0.8;

      // The arches always stand (they make the corridor); monoliths and bars join with the variation's odds
      const useArch = true;
      const useMono = Math.random() < (dist.monoliths ?? 0.5);
      const useBars = Math.random() < (dist.bars ?? 0.3);
      setShape(dist.arch && ARCH_SHAPES[dist.arch] ? dist.arch : SHAPE_NAMES[Math.floor(Math.random() * SHAPE_NAMES.length)]);

      const accentEvery = [0, 2, 4, 7][Math.floor(Math.random() * 4)];
      arches.length = 0;
      if (useArch) {
        const n = Math.random() < 0.5 ? MAX_ARCH : 20;
        const phase0 = Math.floor(Math.random() * 8);
        for (let i = 0; i < n; i++) {
          arches.push({ z: Z_MIN + (i / n) * SPAN, phase: Math.random() * 6.28, mix: accentEvery && (i + phase0) % accentEvery === 0 ? 1 : 0 });
        }
      }
      monos.length = 0;
      if (useMono) {
        const n = Math.random() < 0.5 ? MAX_MONO : 18;
        const accentMono = Math.random() < 0.4;
        for (let i = 0; i < n; i++) {
          const side = i % 2 === 0 ? 1 : -1;
          const x = side * (31 + Math.pow(Math.random(), 1.4) * 85);
          monos.push({
            x,
            z: Z_MIN + (i / n) * SPAN + (Math.random() - 0.5) * 10,
            w: 1.4 + Math.random() * 1.8,
            h: 14 + Math.pow(Math.random(), 1.5) * 44,
            depth: 3 + Math.random() * 7,
            seed: Math.random(),
            mix: accentMono && Math.random() < 0.35 ? 1 : 0,
          });
        }
      }
      bars.length = 0;
      if (useBars) {
        const n = Math.random() < 0.5 ? MAX_BAR : 11;
        const y = useArch ? shape.cy + shape.by + 5 + Math.random() * 4 : 14 + Math.random() * 6;
        for (let i = 0; i < n; i++) {
          bars.push({
            z: Z_MIN + ((i + 0.5) / n) * SPAN,
            y: y + (Math.random() - 0.5) * 1.5,
            half: 22 + Math.random() * 14,
            seed: Math.random(),
            mix: accentEvery && i % 3 === 0 ? 1 : 0,
          });
        }
      }
      archMesh.count = arches.length;
      archMesh.visible = arches.length > 0;
      monoMesh.count = monos.length;
      monoMesh.visible = monos.length > 0;
      barMesh.count = bars.length;
      barMesh.visible = bars.length > 0;

      motes.material.uniforms.uWarmColor.value.copy(U.uLightAccent.value).multiplyScalar(0.25);
      motes.material.uniforms.uCoolColor.value.copy(U.uLightPrimary.value).multiplyScalar(0.25);
    },
    update(ctx) {
      const near = Math.min(1, Math.max(0, (80 + ctx.portalPos.z) / 68));
      hazeMat.uniforms.uPortalNear.value = ctx.portalOpen > 0 ? near * near * (3 - 2 * near) : 0;
      U.uTime.value = ctx.time;
      U.uPortalPos.value.copy(ctx.portalPos);
      U.uPortalOpen.value = ctx.portalOpen;
      if (ctx.portalColor) U.uPortalCol.value.copy(ctx.portalColor);
      writeEmitters(ctx.time, ctx.travelZ);
      sky.position.copy(ctx.camPos);
      hazeMesh.position.copy(ctx.camPos);
      floorMat.uniforms.uTravelZ.value = ctx.travelZ % 24000;

      motes.material.uniforms.uTime.value = ctx.time;
      motes.material.uniforms.uTravelZ.value = ctx.travelZ;
      motes.material.uniforms.uBoost.value = ctx.boost;
      motes.material.uniforms.uPortalPos.value.copy(ctx.portalPos);
      motes.material.uniforms.uPortalOpen.value = ctx.portalOpen;

      if (!ctx.renderer || !ctx.camera) return;
      const renderer = ctx.renderer;
      const cam = ctx.camera;
      const rw = Math.max(240, Math.round(renderer.domElement.width * 0.55));
      const rh = Math.max(150, Math.round(renderer.domElement.height * 0.55));
      if (rtRefl.width !== rw || rtRefl.height !== rh) {
        rtRefl.setSize(rw, rh);
        rtNextRefl.setSize(rw, rh);
      }

      // A little wider than the eye, so bent lookups near the screen edges stay inside the mirror view
      reflCamera.fov = Math.min(150, cam.fov * 1.1);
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
      floorMat.uniforms.uReflH.value = rh;
      floorMat.uniforms.uReflMaxLod.value = Math.max(0, Math.floor(Math.log2(Math.min(rw, rh))) - 2);
      floorMat.uniforms.uTanHalf.value = Math.tan((reflCamera.fov * Math.PI) / 360);

      const prevTarget = renderer.getRenderTarget();
      const prevScissor = renderer.getScissorTest();
      renderer.getClearColor(prevClearCol);
      const prevClearAlpha = renderer.getClearAlpha();

      // The next world as seen in the mirror through the portal, scissored to the portal's box above the floor
      let reflNextTex = null;
      if (!ctx.isPreview && ctx.nextScene && ctx.portalOpen > 0.01 && ctx.portalSystem && -ctx.portalPos.z < 120.0 && -ctx.portalPos.z > 24.0) {
        const p = ctx.portalPos;
        const rad = (ctx.portalScale ?? 20) * 1.25;
        let minX = 1, maxX = -1, minY = 1, maxY = -1;
        for (let cx = -1; cx <= 1; cx += 2) {
          for (let cy = -1; cy <= 1; cy += 2) {
            reflProj.set(p.x + cx * rad, Math.max(p.y + cy * rad, FLOOR_Y), p.z).project(reflCamera);
            minX = Math.min(minX, reflProj.x); maxX = Math.max(maxX, reflProj.x);
            minY = Math.min(minY, reflProj.y); maxY = Math.max(maxY, reflProj.y);
          }
        }
        const sx = Math.max(0, Math.floor((minX * 0.5 + 0.5 - 0.04) * rw));
        const sy = Math.max(0, Math.floor((minY * 0.5 + 0.5 - 0.04) * rh));
        const ex = Math.min(rw, Math.ceil((maxX * 0.5 + 0.5 + 0.04) * rw));
        const ey = Math.min(rh, Math.ceil((maxY * 0.5 + 0.5 + 0.04) * rh));
        if (ex > sx + 1 && ey > sy + 1) {
          rtNextRefl.scissor.set(sx, sy, ex - sx, ey - sy);
          rtNextRefl.scissorTest = true;
          renderer.setRenderTarget(rtNextRefl);
          renderer.setClearColor(0x000000, 1.0);
          renderer.clear(true, true, false);
          renderer.render(ctx.nextScene, reflCamera);
          rtNextRefl.scissorTest = false;
          reflNextTex = rtNextRefl.texture;
        }
      }

      sky.position.copy(reflCamera.position);
      floorMesh.visible = false;
      motes.mesh.visible = false;
      const withPortal = !ctx.isPreview && ctx.portalSystem;
      if (withPortal) ctx.portalSystem.setReflPass(true, reflNextTex, rw, rh, FLOOR_Y);
      renderer.setScissorTest(false);
      renderer.setRenderTarget(rtRefl);
      renderer.setClearColor(U.uFogCol.value, 1.0);
      renderer.clear(true, true, false);
      renderer.render(scene, reflCamera);
      renderer.setRenderTarget(prevTarget);
      renderer.setScissorTest(prevScissor);
      renderer.setClearColor(prevClearCol, prevClearAlpha);
      sky.position.copy(ctx.camPos);
      floorMesh.visible = true;
      motes.mesh.visible = true;
      if (withPortal) ctx.portalSystem.setReflPass(false);
      floorMat.uniforms.uHasRefl.value = 1;
    },
  };
}
