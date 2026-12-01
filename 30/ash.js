// GPU ash particles: they crumble off the live volume, ride the wind grid (fluid.js) and settle into a heap.
import {
  DataTexture,
  RGBAFormat,
  FloatType,
  HalfFloatType,
  NearestFilter,
  ClampToEdgeWrapping,
  WebGLRenderTarget,
  RawShaderMaterial,
  GLSL3,
  Mesh,
  Scene,
  OrthographicCamera,
  InstancedBufferGeometry,
  InstancedBufferAttribute,
  BufferGeometry,
  Float32BufferAttribute,
  Vector3,
  Matrix4,
  Color,
  Sphere,
  LinearFilter,
  Points,
  CustomBlending,
  OneFactor,
  AddEquation,
  IcosahedronGeometry,
  OctahedronGeometry,
} from "three";
import { mergeVertices } from "three/addons/utils/BufferGeometryUtils.js";
import { PipelineMaterial } from "modules/pipeline/PipelineMaterial.js";
import { burnFieldGLSL, fluidAtlasGLSL, colorLayersGLSL, confettiGLSL } from "./burnField.js";
import { FLOOR_Y, PALETTES, confettiUniform, sculptureFieldGLSL } from "./sculpture.js";

// Live volume SDF (w) and its world-space outward normal (xyz) at a world position; w = 1 outside the volume box.
const liveFieldGLSL = /* glsl */ `
vec4 liveField(vec3 wp) {
  vec3 lp = (uInvSculpture * vec4(wp, 1.0)).xyz;
  vec3 t = (lp - uVolMin) / uVolSize;
  if (any(lessThan(t, vec3(0.02))) || any(greaterThan(t, vec3(0.98)))) return vec4(0.0, 1.0, 0.0, 1.0);
  float e = uVolSize / (uVolG - 1.0);
  float d = sampleVolume(tVolume, volumeUvw(lp, uVolMin, uVolSize, uVolG)).r;
  float dx = sampleVolume(tVolume, volumeUvw(lp + vec3(e, 0.0, 0.0), uVolMin, uVolSize, uVolG)).r;
  float dy = sampleVolume(tVolume, volumeUvw(lp + vec3(0.0, e, 0.0), uVolMin, uVolSize, uVolG)).r;
  float dz = sampleVolume(tVolume, volumeUvw(lp + vec3(0.0, 0.0, e), uVolMin, uVolSize, uVolG)).r;
  vec3 g = vec3(dx, dy, dz) - d;
  vec3 n = mat3(uSculptureMatrix) * (g / max(length(g), 1e-5));
  return vec4(n, d);
}
`;

// Deposit map over the floor: PILE_RES² texels across ±PILE_HALF; PILE_SCALE turns summed flake area into height.
const PILE_RES = 128;
const PILE_HALF = 4.5;
const PILE_SCALE = 0.002;
// Steepest heap slope (rise over run) before surface flakes slide down it.
const PILE_REPOSE = 0.7;

// Height of the settled ash heap over the floor, from the deposit map (pileRT).
const pileGLSL = /* glsl */ `
uniform sampler2D tPile;
uniform float uPileHalf;
uniform float uPileScale;
float pileHeight(vec2 xz) {
  vec2 uv = xz / (2.0 * uPileHalf) + 0.5;
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return 0.0;
  return min(textureLod(tPile, uv, 0.0).r * uPileScale, 0.5);
}
// Steepest way down to one of the 8 neighbouring texels (xy) and its slope (z); catches one-texel spikes too.
vec3 pileDownhill(vec2 xz, float rand) {
  const float e = ${((2 * PILE_HALF) / PILE_RES).toFixed(4)};
  float h0 = pileHeight(xz);
  vec3 best = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.7853982 + rand * 0.6;
    vec2 dir = vec2(cos(a), sin(a));
    float s = (h0 - pileHeight(xz + dir * e)) / e;
    if (s > best.z) best = vec3(dir, s);
  }
  return best;
}
`;

// Splats every settled flake into the floor deposit map, weighted by its area.
const depositVS = /* glsl */ `
precision highp float;
in vec2 position;
uniform sampler2D tPos;
uniform sampler2D tVel;
uniform sampler2D tProps;
uniform float uPileHalf;
out float vWeight;
void main() {
  vec4 p = texture(tPos, position);
  float landed = texture(tVel, position).w;
  if (p.w < 1.0 || landed <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    return;
  }
  float size = texture(tProps, position).x;
  vWeight = size * size;
  gl_Position = vec4(p.xz / uPileHalf, 0.0, 1.0);
  gl_PointSize = 3.0;
}
`;

const depositFS = /* glsl */ `
precision highp float;
in float vWeight;
out vec4 outColor;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  outColor = vec4(vWeight * exp(-dot(d, d) * 8.0), 0.0, 0.0, 0.0);
}
`;

const fullscreenVS = /* glsl */ `
in vec3 position;
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const initPosFS = /* glsl */ `
precision highp float;
uniform sampler2D tOrigin;
uniform mat4 uSculptureMatrix;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec4 orig = texture(tOrigin, vUv);
  vec3 wp = (uSculptureMatrix * vec4(orig.xyz, 1.0)).xyz;
  outColor = vec4(wp, 0.0);
}
`;

const initVelFS = /* glsl */ `
precision highp float;
in vec2 vUv;
out vec4 outColor;
void main() {
  outColor = vec4(0.0, 0.0, 0.0, 0.0);
}
`;

// Velocity pass: advects particles through the 3D wind grid.
const simVelFS = (fluidGLSL) => /* glsl */ `
precision highp float;
uniform sampler2D tPos;
uniform sampler2D tVel;
uniform sampler2D tOrigin;
uniform sampler2D tProps;
uniform highp sampler3D tVolume;
uniform float uVolG;
uniform vec3 uVolMin;
uniform float uVolSize;
uniform sampler2D tFluidVel;
uniform vec3 uDomainMin;
uniform vec3 uDomainSize;
uniform mat4 uSculptureMatrix;
uniform mat4 uInvSculpture;
uniform float uDt;
uniform float uTime;
uniform vec3 uWindDir;
uniform float uWindSpeed;
uniform float uGust;
uniform float uGravity;
uniform vec3 uPointerVel;
uniform vec3 uFloorPtrPos;
uniform vec3 uFloorPtrVel;
uniform float uFloorPtrStrength;
uniform float uFloorY;
uniform float uAirCell;
uniform float uSweep;
uniform vec3 uSweepDir;
uniform float uLaunchDown;

in vec2 vUv;
out vec4 outColor;

${burnFieldGLSL}
${fluidAtlasGLSL}
${fluidGLSL}
${liveFieldGLSL}
${pileGLSL}

vec3 farWindAt(vec3 worldPos) {
  // Same boundary layer as the grid's inflow (fluid.js windAt).
  float layer = 0.25 + 0.75 * smoothstep(0.0, 0.97, worldPos.y - uFloorY);
  return normalize(vec3(uWindDir.x, 0.0, uWindDir.z) + vec3(1e-4, 0.0, 0.0)) * (uWindSpeed + uGust * 1.4) * layer;
}

vec3 sampleFluidVelocity(vec3 worldPos) {
  vec3 uvw = (worldPos - uDomainMin) / uDomainSize;
  vec3 clamped = clamp(uvw, vec3(0.0), vec3(1.0));
  vec3 fVel = fluidVelocity(tFluidVel, worldPos);
  vec3 outside = abs(uvw - clamped);
  float outDist = max(outside.x, max(outside.y, outside.z));
  return mix(fVel, farWindAt(worldPos), smoothstep(0.0, 0.15, outDist));
}

void main() {
  vec4 posState = texture(tPos, vUv);
  vec4 velState = texture(tVel, vUv);
  vec4 orig = texture(tOrigin, vUv);
  vec4 props = texture(tProps, vUv);

  vec3 pos = posState.xyz;
  float state = posState.w;
  vec3 vel = velState.xyz;

  float buoyancy = props.y;
  float rand = props.w;

  float dt = clamp(uDt, 0.0, 0.05);
  if (dt <= 0.0) {
    outColor = velState;
    return;
  }

  vec3 volUvw = clamp(volumeUvw(orig.xyz, uVolMin, uVolSize, uVolG), vec3(0.0), vec3(1.0));
  float dustBurst = sampleVolume(tVolume, volUvw).b;

  vec3 fluidVel = sampleFluidVelocity(pos);

  if (state < 1.0) {
    vec3 wDir = normalize(uWindDir + vec3(1e-4, 0.0, 0.0));
    vec3 launchVel = fluidVel * (0.65 + 0.45 * buoyancy) + wDir * (0.14 + 0.28 * uWindSpeed);
    launchVel += (hash33(ivec3(gl_FragCoord.xy, int(uTime * 12.0))) - 0.5) * 0.6;
    launchVel.y += 0.09 * buoyancy;
    // Off the surface first, so flakes from the windward face don't blow back into the solid.
    vec4 lf = liveField(pos);
    launchVel += lf.xyz * (0.14 + 0.22 * rand);
    // Some pieces shed their flakes down along the surface instead (crystal).
    launchVel += (vec3(0.0, -1.0, 0.0) + lf.xyz * lf.y) * uLaunchDown * (0.6 + 0.6 * rand);
    launchVel.xz *= 1.0 - 0.6 * uLaunchDown;
    // Dusted off by the cursor: thrown along its sweep.
    if (dustBurst > 0.02) {
      launchVel += uPointerVel * (0.65 + 0.65 * buoyancy) * min(1.5, dustBurst);
      launchVel.y += 0.22 * dustBurst;
    }
    outColor = vec4(launchVel, 0.0);
    return;
  }

  // 0 = finest dust, 1 = heaviest crumb.
  float heavy = clamp((1.3 - buoyancy) / 1.05, 0.0, 1.0);
  vec4 lf = liveField(pos);
  float floorH = uFloorY + pileHeight(pos.xz);
  float landed = 0.0;

  // Once down, a flake stays down until something lifts it, so the heap can't shed flakes as it settles.
  if ((velState.w > 0.0 || pos.y <= floorH + 0.012) && vel.y <= 0.02) {
    // Settled: stuck by friction; only strong air near the floor slides or lifts it.
    landed = min(1.0, velState.w + 0.001 + dt * 3.0);
    vel.y = 0.0;
    vel.xz *= exp(-dt * 30.0);
    vec3 air = sampleFluidVelocity(pos + vec3(0.0, 0.12, 0.0));
    float shear = length(air.xz) + uGust * 1.3;
    bool surface = pos.y > floorH - 0.03;
    float slide = shear - (0.75 + 0.8 * heavy + 0.3 * rand);
    if (slide > 0.0 && surface) vel.xz += air.xz * min(slide, 1.0) * dt * 8.0;
    // Surface flakes on a slope steeper than the angle of repose roll down it.
    vec3 down = pileDownhill(pos.xz, rand);
    float steep = down.z - ${PILE_REPOSE.toFixed(2)};
    if (steep > 0.0 && surface) vel.xz += down.xy * min(steep, 1.0) * dt * 12.0;
    float lift = shear - (1.4 + 1.0 * heavy + 0.5 * rand);
    if (lift > 0.0 && surface) {
      vel.y += (0.4 + 2.5 * min(lift, 1.0)) * (1.0 - 0.6 * heavy);
      vel.xz += air.xz * dt * 3.0;
      landed = 0.0;
    }
    // The clearing gust peels the heap from its upwind end to its downwind end, lifting more than it pushes.
    float along = clamp((dot(pos.xz, uSweepDir.xz) + 1.2) / 4.0, 0.0, 1.0);
    if (uSweep > 0.03 + 0.62 * along + 0.18 * rand) {
      vel.y += (1.1 + 2.4 * fract(rand * 5.3)) * (1.0 - 0.45 * heavy);
      vel.xz += uSweepDir.xz * (0.2 + 0.9 * rand);
      landed = 0.0;
    }
  } else {
    // Airborne: drag toward the air plus a settling speed by size, so crumbs drop near the base and dust drifts.
    float terminal = uGravity * mix(0.1, 1.9, heavy * heavy) * (0.5 + rand);
    float rate = mix(7.0, 2.0, heavy);
    // The grid cells hugging the solid carry only its spin, so dust there feels the open wind instead.
    vec3 air = mix(farWindAt(pos) * 0.85, fluidVel, smoothstep(0.0, 3.0 * uAirCell, lf.w));
    // Updrafts carry less near the floor, so eddies there don't hold dust up for good.
    float updraft = 0.4 * smoothstep(0.0, 0.6, pos.y - floorH);
    vec3 target = air * mix(1.0, 0.7, heavy) * vec3(1.0, updraft, 1.0) - vec3(0.0, terminal, 0.0);
    // Fresh ash puffs up off the surface before it drifts away (age runs at 0.3 a second).
    float light = (1.0 - heavy) * (1.0 - heavy);
    target.y += 0.45 * light * exp(-(state - 1.0) * 4.0) * (0.6 + 0.8 * rand);
    // Fine dust streams off downwind, thinning as it goes, instead of dropping by the piece.
    target += farWindAt(pos) * 0.7 * light * (0.6 + 0.8 * fract(rand * 5.7));
    // Each grain rides the gust at its own speed, faster higher up, so the heap lifts as a thinning plume.
    float gr = fract(rand * 3.7 + props.z * 0.13);
    float high = smoothstep(0.0, 1.4, pos.y - floorH);
    target += uSweepDir * (0.5 + (1.0 + 3.2 * gr) * (0.25 + 0.75 * high)) * (1.0 - 0.3 * heavy) * uSweep;
    target.y += (0.7 + 1.7 * fract(rand * 9.1)) * (1.0 - 0.6 * heavy) * (1.0 - 0.5 * high) * uSweep;
    // Eddies tied to space, so neighbouring grains roll together and the plume tears apart.
    vec3 q = pos * 2.3 + vec3(0.0, -uTime * 1.7, uTime * 0.9);
    vec3 eddy = vec3(sin(q.y + 1.7 * sin(q.z)), sin(q.z + 1.3 * sin(q.x)), sin(q.x + 1.9 * sin(q.y)));
    target += (eddy * 1.3 + vec3(sin(props.z * 2.3 + uTime * 3.1), 0.6 * sin(props.z * 1.1 + uTime * 2.3), cos(props.z * 3.7 + uTime * 2.7)) * 0.5) * uSweep * (1.0 - 0.7 * heavy);
    rate += 1.5 * uSweep;
    // Per-flake wander, so a falling sheet of dust breaks up.
    target.xz += vec2(sin(props.z + uTime * (0.6 + 0.8 * rand)), cos(props.z * 1.7 + uTime * (0.5 + 0.7 * rand))) * 0.3 * (1.0 - heavy);
    // Light dust always rolls in the eddies, so a cloud never keeps the shape it came off.
    target += eddy * 0.5 * light;
    vel += (target - vel) * clamp(rate * dt, 0.0, 1.0);
  }

  // Cursor stir on the floor kicks settled and low ash back into the air.
  if (uFloorPtrStrength > 0.005 && pos.y < uFloorY + 0.65) {
    vec3 df = pos - uFloorPtrPos;
    float r2 = dot(df.xz, df.xz) + df.y * df.y * 2.5;
    float stir = exp(-r2 * 1.75) * uFloorPtrStrength;
    if (stir > 0.008) {
      vec3 outDir = normalize(vec3(df.x, 0.0, df.z) + vec3(1e-4, 0.0, 0.0));
      vec3 swirl = vec3(-outDir.z, 0.0, outDir.x);
      vec3 kick = uFloorPtrVel * (1.2 + 0.8 * (1.0 - heavy))
                + (outDir * 0.65 + swirl * 0.95) * (0.6 + 0.7 * rand)
                + vec3(0.0, (0.85 + 1.15 * (1.0 - heavy)) * (0.5 + 0.7 * rand), 0.0);
      vel += kick * stir * dt * 13.0;
      if (vel.y > 0.02) landed = 0.0;
    }
  }

  // Near the live solid: no velocity into it, and a push back out.
  if (lf.w < 0.06) {
    float vn = dot(vel, lf.xyz);
    if (vn < 0.0) vel -= vn * lf.xyz;
    vel += lf.xyz * (0.06 - lf.w) * 12.0 * dt;
  }

  float speed = length(vel);
  if (speed > 10.0) vel *= 10.0 / speed;

  // w: how long the flake has lain on the floor (0 airborne, ramps to 1).
  outColor = vec4(vel, landed);
}
`;

// Grains that came loose (x) and landed (y) in about the last RATE_WINDOW seconds, per 8² block.
const RATE_WINDOW = 0.25;
const RATE_BLOCK = 8;
const rateFS = /* glsl */ `
precision highp float;
uniform sampler2D tPos;
uniform sampler2D tVel;
out vec4 outColor;
void main() {
  ivec2 b = ivec2(gl_FragCoord.xy) * ${RATE_BLOCK};
  vec4 sum = vec4(0.0);
  for (int y = 0; y < ${RATE_BLOCK}; y++) {
    for (int x = 0; x < ${RATE_BLOCK}; x++) {
      ivec2 c = b + ivec2(x, y);
      float s = texelFetch(tPos, c, 0).w;
      if (s < 1.0) continue;
      float w = texelFetch(tVel, c, 0).w;
      // Age runs at 0.3 a second while airborne, the landed ramp at about 3 a second.
      if (w <= 0.0 && s < ${(1 + 0.3 * RATE_WINDOW).toFixed(4)}) sum.x += 1.0;
      else if (w > 0.0 && w < ${(3 * RATE_WINDOW).toFixed(4)}) sum.y += 1.0;
    }
  }
  outColor = sum;
}
`;

// Per COUNT_BLOCK² block: grains drawn in the frustum (x), of them airborne (y) and landed (z), and all detached (w).
const COUNT_BLOCK = 16;
const countFS = /* glsl */ `
precision highp float;
uniform sampler2D tPos;
uniform sampler2D tVel;
uniform mat4 uViewProj;
uniform float uFade;
out vec4 outColor;
void main() {
  ivec2 b = ivec2(gl_FragCoord.xy) * ${COUNT_BLOCK};
  vec4 sum = vec4(0.0);
  for (int y = 0; y < ${COUNT_BLOCK}; y++) {
    for (int x = 0; x < ${COUNT_BLOCK}; x++) {
      ivec2 c = b + ivec2(x, y);
      vec4 p = texelFetch(tPos, c, 0);
      if (p.w < 1.0) continue;
      sum.w += 1.0;
      float age = max(0.0, p.w - 1.0);
      float size = (1.0 - smoothstep(4.2, 8.8, length(p.xyz))) * (1.0 - smoothstep(5.5, 10.5, age)) * (1.0 - uFade);
      if (size <= 0.01) continue;
      vec4 clip = uViewProj * vec4(p.xyz, 1.0);
      if (clip.w <= 0.05) continue;
      // Margin for the grain's own size.
      if (any(greaterThan(abs(clip.xy / clip.w), vec2(1.04)))) continue;
      sum.x += 1.0;
      if (texelFetch(tVel, c, 0).w > 0.0) sum.z += 1.0;
      else sum.y += 1.0;
    }
  }
  outColor = sum;
}
`;

// Position and state pass: attached flakes grow on the crust and detach once the front carves past them.
const simPosFS = (fluidGLSL) => /* glsl */ `
precision highp float;
uniform sampler2D tPos;
uniform sampler2D tVel;
uniform sampler2D tOrigin;
uniform sampler2D tProps;
uniform float uVolG;
uniform vec3 uVolMin;
uniform float uVolSize;
uniform sampler2D tFluidVel;
uniform mat4 uSculptureMatrix;
uniform mat4 uInvSculpture;
uniform float uDt;
uniform float uGust;
uniform float uFloorY;

in vec2 vUv;
out vec4 outColor;

${burnFieldGLSL}
${sculptureFieldGLSL}
${fluidAtlasGLSL}
${fluidGLSL}
${liveFieldGLSL}
${pileGLSL}

void main() {
  vec4 posState = texture(tPos, vUv);
  vec4 velState = texture(tVel, vUv);
  vec3 vel = velState.xyz;
  vec4 orig = texture(tOrigin, vUv);
  vec4 props = texture(tProps, vUv);

  vec3 pos = posState.xyz;
  float state = posState.w;

  float buoyancy = props.y;
  float rand = props.w;

  float dt = clamp(uDt, 0.0, 0.05);
  if (dt <= 0.0) {
    outColor = posState;
    return;
  }

  vec3 restWorld = (uSculptureMatrix * vec4(orig.xyz, 1.0)).xyz;
  vec3 volUvw = clamp(volumeUvw(orig.xyz, uVolMin, uVolSize, uVolG), vec3(0.0), vec3(1.0));
  vec4 vol = sampleVolume(tVolume, volUvw);
  float liveSdf = vol.r;
  float dustBurst = vol.b;

  if (state < 1.0) {
    pos = restWorld;

    float localFluidSpeed = length(fluidVelocity(tFluidVel, pos));
    float shear = max(localFluidSpeed, uGust * 1.8);

    // Detach only where the front has carved the volume (atlas .a is the original SDF), staggered over a band.
    bool eroded = liveSdf - vol.a > 0.01 + rand * 0.02;
    bool carvedOut = eroded && liveSdf >= -0.02 + (rand - 0.5) * 0.06;
    bool mouseDusted = dustBurst > 0.08 && liveSdf >= -0.06 + (rand - 0.5) * 0.04;
    bool carvedAway = eroded && liveSdf > 0.05 + rand * 0.03;
    // Its chip of the sculpture has broken off, leaving it in the air: it goes too, rather than hover.
    if (liveSdf - vol.a > 0.0 && !carvedAway) {
      vec3 fi;
      carvedAway = sculptureField(orig.xyz, fi) > 0.004 + rand * 0.006;
    }
    if (mouseDusted || carvedAway || (carvedOut && (shear > 0.04 || dustBurst > 0.01))) {
      state = 1.0;
    }

    outColor = vec4(pos, state);
    return;
  }

  // Detached: integrate the velocity, kept out of the solid.
  pos += vel * dt;
  vec4 lf = liveField(pos);
  if (lf.w < 0.0) pos += lf.xyz * (0.01 - lf.w);
  // Land on the heap (jittered against z-fighting); resting flakes stay put as it grows over them.
  bool resting = velState.w > 0.0 && dot(vel.xz, vel.xz) < 1e-4;
  float floorH = uFloorY + 0.002 + 0.006 * rand + (resting ? 0.0 : pileHeight(pos.xz));
  if (pos.y < floorH || (velState.w > 0.0 && !resting)) pos.y = floorH;
  // Settled flakes stop ageing (and tumbling), so the drift lasts.
  if (velState.w <= 0.0) state += dt * 0.30;

  outColor = vec4(pos, state);
}
`;

function createAshSystem(renderer, fluid, volume, { texW = 512, texH = 256, field } = {}) {
  const count = texW * texH;
  const hasFloatRT = renderer.extensions.has("EXT_color_buffer_float");
  const rtType = hasFloatRT ? FloatType : HalfFloatType;

  const rtOpts = {
    type: rtType,
    format: RGBAFormat,
    minFilter: NearestFilter,
    magFilter: NearestFilter,
    wrapS: ClampToEdgeWrapping,
    wrapT: ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  };

  let posA = new WebGLRenderTarget(texW, texH, rtOpts);
  let posB = new WebGLRenderTarget(texW, texH, rtOpts);
  let velA = new WebGLRenderTarget(texW, texH, rtOpts);
  let velB = new WebGLRenderTarget(texW, texH, rtOpts);

  let tOrigin = new DataTexture(new Float32Array(count * 4), texW, texH, RGBAFormat, FloatType);
  tOrigin.minFilter = NearestFilter;
  tOrigin.magFilter = NearestFilter;
  tOrigin.needsUpdate = true;

  let tProps = new DataTexture(new Float32Array(count * 4), texW, texH, RGBAFormat, FloatType);
  tProps.minFilter = NearestFilter;
  tProps.magFilter = NearestFilter;
  tProps.needsUpdate = true;

  const simCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quadGeo = new BufferGeometry();
  quadGeo.setAttribute(
    "position",
    new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3),
  );

  const sharedSimUniforms = {
    tPos: { value: posA.texture },
    tVel: { value: velA.texture },
    tOrigin: { value: tOrigin },
    tProps: { value: tProps },
    tVolume: { value: volume.texture },
    uVolG: { value: volume.G },
    uVolMin: { value: volume.box.min },
    uVolSize: { value: volume.box.size },
    tFluidVel: { value: fluid.velocityTexture },
    uDomainMin: { value: fluid.box.min },
    uDomainSize: { value: fluid.box.size },
    uSculptureMatrix: { value: new Matrix4() },
    uInvSculpture: { value: new Matrix4() },
    uDt: { value: 0 },
    uTime: { value: 0 },
    uWindDir: { value: new Vector3(1, 0, 0.15).normalize() },
    uWindSpeed: { value: 0.9 },
    uGust: { value: 0 },
    uGravity: { value: 0.24 },
    uPointerVel: { value: new Vector3() },
    uFloorPtrPos: { value: new Vector3(0, -100, 0) },
    uFloorPtrVel: { value: new Vector3() },
    uFloorPtrStrength: { value: 0 },
    uFloorY: { value: FLOOR_Y },
    uAirCell: { value: fluid.grid.cell },
    uSweep: { value: 0 },
    uSweepDir: { value: new Vector3(1, 0, 0) },
    uLaunchDown: { value: 0 },
    tPile: { value: null },
    uPileHalf: { value: PILE_HALF },
    // Per flake, so a heap is as tall whatever the quality's flake count.
    uPileScale: { value: (PILE_SCALE * 131072) / (texW * texH) },
  };

  const makePass = (fragmentShader) => {
    const mat = new RawShaderMaterial({
      glslVersion: GLSL3,
      vertexShader: fullscreenVS,
      fragmentShader,
      uniforms: sharedSimUniforms,
      depthTest: false,
      depthWrite: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(quadGeo, mat));
    return { scene, mat };
  };

  const initPosPass = makePass(initPosFS);
  const initVelPass = makePass(initVelFS);
  const simVelPass = makePass(simVelFS(fluid.sampleGLSL));
  const simPosPass = makePass(simPosFS(fluid.sampleGLSL));

  // Full float where it can be blended: fp16 sums drop the light flakes once a heap is tall.
  const ext = renderer.extensions;
  const floatPile = hasFloatRT && ext.has("EXT_float_blend");
  const pileFilter = !floatPile || ext.has("OES_texture_float_linear") ? LinearFilter : NearestFilter;
  const pileRT = new WebGLRenderTarget(PILE_RES, PILE_RES, {
    type: floatPile ? FloatType : HalfFloatType,
    format: RGBAFormat,
    minFilter: pileFilter,
    magFilter: pileFilter,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  sharedSimUniforms.tPile.value = pileRT.texture;
  // The sculpture's live solid (sculpture.js fieldUniforms), for the position pass.
  if (field) Object.assign(sharedSimUniforms, field);
  const depositGeo = new BufferGeometry();
  const depositUv = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    depositUv[i * 2] = ((i % texW) + 0.5) / texW;
    depositUv[i * 2 + 1] = (Math.floor(i / texW) + 0.5) / texH;
  }
  depositGeo.setAttribute("position", new Float32BufferAttribute(depositUv, 2));
  // Set by hand: three can't compute one from 2-component positions.
  depositGeo.boundingSphere = new Sphere();
  const depositMat = new RawShaderMaterial({
    glslVersion: GLSL3,
    vertexShader: depositVS,
    fragmentShader: depositFS,
    uniforms: sharedSimUniforms,
    depthTest: false,
    depthWrite: false,
    blending: CustomBlending,
    blendEquation: AddEquation,
    blendSrc: OneFactor,
    blendDst: OneFactor,
  });
  const depositPoints = new Points(depositGeo, depositMat);
  depositPoints.frustumCulled = false;
  const depositScene = new Scene();
  depositScene.add(depositPoints);
  const clearColor = new Color();

  function deposit() {
    sharedSimUniforms.tPos.value = posA.texture;
    sharedSimUniforms.tVel.value = velA.texture;
    const prev = renderer.getRenderTarget();
    renderer.getClearColor(clearColor);
    const clearAlpha = renderer.getClearAlpha();
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(pileRT);
    renderer.clear(true, false, false);
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(depositScene, simCamera);
    renderer.autoClear = autoClear;
    renderer.setRenderTarget(prev);
    renderer.setClearColor(clearColor, clearAlpha);
  }

  const rateW = texW / RATE_BLOCK;
  const rateH = texH / RATE_BLOCK;
  const rateRT = hasFloatRT ? new WebGLRenderTarget(rateW, rateH, { ...rtOpts }) : null;
  const rateUniforms = { tPos: { value: null }, tVel: { value: null } };
  const ratePass = { scene: new Scene() };
  ratePass.scene.add(
    new Mesh(quadGeo, new RawShaderMaterial({ glslVersion: GLSL3, vertexShader: fullscreenVS, fragmentShader: rateFS, uniforms: rateUniforms, depthTest: false, depthWrite: false })),
  );
  const rateRead = new Float32Array(rateW * rateH * 4);
  let rating = false;

  const countW = Math.ceil(texW / COUNT_BLOCK);
  const countH = Math.ceil(texH / COUNT_BLOCK);
  const countRT = hasFloatRT ? new WebGLRenderTarget(countW, countH, { ...rtOpts }) : null;
  const countUniforms = { tPos: { value: null }, tVel: { value: null }, uViewProj: { value: new Matrix4() }, uFade: { value: 0 } };
  const countPass = { scene: new Scene() };
  countPass.scene.add(
    new Mesh(quadGeo, new RawShaderMaterial({ glslVersion: GLSL3, vertexShader: fullscreenVS, fragmentShader: countFS, uniforms: countUniforms, depthTest: false, depthWrite: false })),
  );
  const countRead = new Float32Array(countW * countH * 4);

  const compile = () =>
    Promise.all([...[simVelPass, simPosPass, ratePass, countPass].map((p) => p.scene), depositScene].map((sc) => renderer.compileAsync(sc, simCamera)));

  function runPass(pass, target) {
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(target);
    renderer.render(pass.scene, simCamera);
    renderer.setRenderTarget(prev);
  }

  let reading = false;
  let readFailed = false;
  // Async count of the grains in the camera frustum (countFS); null where float targets can't be read.
  async function readCounts(camera) {
    if (!countRT || readFailed || reading) return null;
    reading = true;
    camera.updateMatrixWorld();
    countUniforms.uViewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const fade = renderUniforms.uFade.value;
    countUniforms.uFade.value = fade;
    countUniforms.tPos.value = posA.texture;
    countUniforms.tVel.value = velA.texture;
    runPass(countPass, countRT);
    try {
      await renderer.readRenderTargetPixelsAsync(countRT, 0, 0, countW, countH, countRead);
      let shown = 0, air = 0, floor = 0, detached = 0;
      for (let i = 0; i < countRead.length; i += 4) {
        shown += countRead[i];
        air += countRead[i + 1];
        floor += countRead[i + 2];
        detached += countRead[i + 3];
      }
      return { shown, air, floor, detached, count, fade };
    } catch {
      readFailed = true;
      return null;
    } finally {
      reading = false;
    }
  }

  // Async: grains a second coming loose and landing, as fractions of all; null without float readback or while busy.
  async function readRates() {
    if (!rateRT || readFailed || rating) return null;
    rating = true;
    rateUniforms.tPos.value = posA.texture;
    rateUniforms.tVel.value = velA.texture;
    runPass(ratePass, rateRT);
    try {
      await renderer.readRenderTargetPixelsAsync(rateRT, 0, 0, rateW, rateH, rateRead);
      let detach = 0, land = 0;
      for (let i = 0; i < rateRead.length; i += 4) {
        detach += rateRead[i];
        land += rateRead[i + 1];
      }
      return { detach: detach / count / RATE_WINDOW, land: land / count / RATE_WINDOW };
    } catch {
      readFailed = true;
      return null;
    } finally {
      rating = false;
    }
  }

  // Ranges packed by shapes.js: crumbs and chunks up to crumbCount, small grains up to bigCount, then the fine dust.
  function uploadShape(origins, props, crumbCount, bigCount, sculptureMatrix) {
    split = Math.min(count, Math.max(0, bigCount ?? count));
    crumbSplit = Math.min(split, Math.max(0, crumbCount ?? split));
    smallTexCoord.array.set(texCoords.subarray(crumbSplit * 2, split * 2));
    smallTexCoord.needsUpdate = true;
    dustTexCoord.array.set(texCoords.subarray(split * 2));
    dustTexCoord.needsUpdate = true;
    tOrigin.image.data.set(origins);
    tOrigin.needsUpdate = true;
    tProps.image.data.set(props);
    tProps.needsUpdate = true;
    sharedSimUniforms.uSculptureMatrix.value.copy(sculptureMatrix);
    reset(sculptureMatrix);
  }

  function reset(sculptureMatrix) {
    sharedSimUniforms.uSculptureMatrix.value.copy(sculptureMatrix);
    sharedSimUniforms.uInvSculpture.value.copy(sculptureMatrix).invert();
    runPass(initPosPass, posA);
    runPass(initPosPass, posB);
    runPass(initVelPass, velA);
    runPass(initVelPass, velB);
    deposit();
    renderUniforms.tPos.value = posA.texture;
    renderUniforms.tPrevPos.value = posB.texture;
    renderUniforms.tVel.value = velA.texture;
    setLive(false);
  }

  // Until the piece first erodes or is dusted no grain can show: the sim and the grain draws are skipped.
  let live = true;
  let split = count;
  let crumbSplit = count;
  function setLive(v) {
    live = v;
    instGeo.instanceCount = v ? crumbSplit : 0;
    smallGeo.instanceCount = v ? split - crumbSplit : 0;
    dustGeo.instanceCount = v ? count - split : 0;
  }

  // Sub-steps of at most MAX_SUB_DT, so grains move the same at low frame rates.
  const MAX_SUB_DT = 1 / 30;
  function step(dt, time, state) {
    if (dt <= 0) {
      renderUniforms.tPrevPos.value = posA.texture;
      return;
    }
    if (!live) return;
    sharedSimUniforms.tVolume.value = volume.texture;
    sharedSimUniforms.uVolSize.value = volume.box.size;
    sharedSimUniforms.tFluidVel.value = fluid.velocityTexture;
    sharedSimUniforms.uSculptureMatrix.value.copy(state.sculptureMatrix);
    sharedSimUniforms.uInvSculpture.value.copy(state.sculptureMatrix).invert();
    sharedSimUniforms.uWindDir.value.copy(state.windDir);
    sharedSimUniforms.uWindSpeed.value = state.windSpeed;
    sharedSimUniforms.uGust.value = state.gust;
    sharedSimUniforms.uGravity.value = state.gravity;
    sharedSimUniforms.uPointerVel.value.copy(state.pointerVel);
    if (state.floorPtrPos) sharedSimUniforms.uFloorPtrPos.value.copy(state.floorPtrPos);
    if (state.floorPtrVel) sharedSimUniforms.uFloorPtrVel.value.copy(state.floorPtrVel);
    sharedSimUniforms.uFloorPtrStrength.value = state.floorPtrStrength ?? 0;
    sharedSimUniforms.uLaunchDown.value = state.launchDown ?? 0;

    const n = Math.min(4, Math.ceil(dt / MAX_SUB_DT - 1e-6));
    const sub = dt / n;
    sharedSimUniforms.uDt.value = sub;
    for (let k = 0; k < n; k++) {
      sharedSimUniforms.uTime.value = time - dt + (k + 1) * sub;
      sharedSimUniforms.tPos.value = posA.texture;
      sharedSimUniforms.tVel.value = velA.texture;
      runPass(simVelPass, velB);

      sharedSimUniforms.tVel.value = velB.texture;
      runPass(simPosPass, posB);

      let tmp = posA; posA = posB; posB = tmp;
      tmp = velA; velA = velB; velB = tmp;
    }

    renderUniforms.tPos.value = posA.texture;
    renderUniforms.tPrevPos.value = posB.texture;
    renderUniforms.tVel.value = velA.texture;
    deposit();
  }

  // One irregular grain per instance, its corners and normals jittered per grain in displace(): an icosahedron for
  // crumbs and chunks, an octahedron for the small grains and fine dust, which are a pixel or two across.
  const grainGeometry = (solid) => {
    const geo = new InstancedBufferGeometry();
    const merged = mergeVertices(solid.deleteAttribute("normal").deleteAttribute("uv"));
    const pos = merged.getAttribute("position");
    geo.setAttribute("position", pos);
    geo.setAttribute("normal", pos);
    geo.setAttribute("uv", new Float32BufferAttribute(new Float32Array(pos.count * 2), 2));
    geo.setIndex(merged.getIndex());
    solid.dispose();
    return geo;
  };
  const instGeo = grainGeometry(new IcosahedronGeometry(1, 0));
  const smallGeo = grainGeometry(new OctahedronGeometry(1, 0));
  const dustGeo = grainGeometry(new OctahedronGeometry(1, 0));

  const texCoords = new Float32Array(count * 2);
  let ptr = 0;
  for (let y = 0; y < texH; y++) {
    const v = (y + 0.5) / texH;
    for (let x = 0; x < texW; x++) {
      texCoords[ptr++] = (x + 0.5) / texW;
      texCoords[ptr++] = v;
    }
  }
  instGeo.setAttribute("aTexCoord", new InstancedBufferAttribute(texCoords, 2));
  const smallTexCoord = new InstancedBufferAttribute(new Float32Array(count * 2), 2);
  smallGeo.setAttribute("aTexCoord", smallTexCoord);
  const dustTexCoord = new InstancedBufferAttribute(new Float32Array(count * 2), 2);
  dustGeo.setAttribute("aTexCoord", dustTexCoord);
  instGeo.instanceCount = count;
  smallGeo.instanceCount = 0;
  dustGeo.instanceCount = 0;
  // Only sizes the shadow fit (the mesh is never culled): the piece and the floor downwind of it.
  instGeo.boundingSphere = new Sphere(new Vector3(1, -0.1, 0.3), 2.2);
  smallGeo.boundingSphere = instGeo.boundingSphere;
  dustGeo.boundingSphere = instGeo.boundingSphere;

  const renderUniforms = {
    tPos: { value: posA.texture },
    tPrevPos: { value: posB.texture },
    tVel: { value: velA.texture },
    tOrigin: { value: tOrigin },
    tProps: { value: tProps },
    uAshSize: { value: 0.015 },
    uFade: { value: 0 },
    uLayerMode: { value: 0 },
    uConfetti: confettiUniform,
    uSeedOffset: { value: 0 },
    uAshColor: { value: new Color(PALETTES.alabaster.ash) },
  };

  const material = new PipelineMaterial({
    color: 0xffffff,
    roughness: 0.95,
    metalness: 0.0,
    uniforms: renderUniforms,
    varyings: {
      vState: "float",
      vSeed: "float",
      vRand: "float",
      vSizeClass: "float",
      vOrigPos: "vec3",
      vDepth: "float",
    },
    vertexPars: /* glsl */ `
      in vec2 aTexCoord;
      uniform sampler2D tPos;
      uniform sampler2D tPrevPos;
      uniform sampler2D tVel;
      uniform sampler2D tOrigin;
      uniform sampler2D tProps;
      uniform float uAshSize;
      uniform float uFade;
      uniform int uLayerMode;

      mat3 axisAngle(vec3 k, float a) {
        float c = cos(a);
        float s = sin(a);
        float t = 1.0 - c;
        return mat3(
          t * k.x * k.x + c, t * k.x * k.y + s * k.z, t * k.x * k.z - s * k.y,
          t * k.x * k.y - s * k.z, t * k.y * k.y + c, t * k.y * k.z + s * k.x,
          t * k.x * k.z + s * k.y, t * k.y * k.z - s * k.x, t * k.z * k.z + c
        );
      }
      float grainHash(float a, float b) {
        return fract(sin(a * 12.9898 + b * 78.233) * 43758.5453);
      }
    `,
    vertex: /* glsl */ `
      vec3 displace(vec3 p, inout vec3 n) {
        vec4 ps = pipelinePrevPose ? texture(tPrevPos, aTexCoord) : texture(tPos, aTexCoord);
        vec3 center = ps.xyz;
        float state = ps.w;
        vState = state;
        // Grains show only once loose: one still attached would mark where the surface was. Skip their other fetches.
        if (state < 1.0) return vec3(0.0);
        vec4 pr = texture(tProps, aTexCoord);
        float sizeMul = pr.x;
        #ifdef PIPELINE_SHADOW
        // Fine dust is far below a shadow-map texel.
        if (sizeMul < 0.28) return vec3(0.0);
        #endif
        vec4 vh = texture(tVel, aTexCoord);
        vec4 orig = texture(tOrigin, aTexCoord);
        float spinSeed = pr.z;
        float rand = pr.w;

        vSeed = spinSeed;
        vRand = rand;
        vSizeClass = sizeMul;
        vOrigPos = orig.xyz;
        vDepth = orig.w;

        // Grows in as it comes off the surface.
        float age = state - 1.0;
        float appear = mix(0.2, 1.0, smoothstep(0.0, 0.08, age));
        float distFade = 1.0 - smoothstep(4.2, 8.8, length(center));
        float ageFade = 1.0 - smoothstep(5.5, 10.5, age);
        float radius = uAshSize * sizeMul * appear * distFade * ageFade * (1.0 - uFade);
        if (radius <= 0.0002) return vec3(0.0);

        // Irregular grain: each corner pushed in or out and sideways, the whole flattened into a chip or left a lump.
        float corner = dot(p, vec3(1.0, 2.7, 4.1)) + rand * 7.0;
        vec3 wobble = vec3(grainHash(spinSeed, corner), grainHash(spinSeed + 1.7, corner), grainHash(spinSeed + 3.1, corner)) - 0.5;
        vec3 shape = vec3(1.0, 0.65 + 0.35 * fract(rand * 7.31), 0.75 + 0.25 * fract(rand * 13.7));
        // Confetti from inside the piece is larger, thin paper.
        if (uLayerMode == 2) {
          float paper = smoothstep(0.01, 0.025, orig.w);
          shape = mix(shape, vec3(1.3, 0.07, 1.1 + 0.3 * fract(rand * 5.9)), paper);
          radius *= 1.0 + 0.6 * paper;
        }
        vec3 local = (p * (0.75 + 0.35 * grainHash(spinSeed, corner + 0.5)) + wobble * 0.3) * shape;

        // Random fixed pose; airborne grains tumble (age runs at 0.3 per second), the small ones faster.
        vec3 axis = normalize(vec3(sin(spinSeed * 3.1), cos(spinSeed * 1.7 + rand * 4.0), sin(rand * 9.0 + 1.0)) + vec3(1e-3));
        float spinRate = (10.0 + 22.0 * fract(rand * 3.7)) / (0.7 + 0.6 * sizeMul);
        mat3 R = axisAngle(axis, spinSeed * 2.3 + age * spinRate);
        vec3 offset = R * local * radius;
        n = R * normalize(p / shape + wobble * 0.9);

        float spd = length(vh.xyz);
        if (spd > 0.4) {
          vec3 vDir = vh.xyz / spd;
          offset += vDir * dot(offset, vDir) * min(1.0, spd * 0.12);
        }
        // Settled grains slump onto the floor.
        offset.y *= mix(1.0, 0.45, smoothstep(0.0, 1.0, vh.w));

        return center + offset;
      }
    `,
    fragmentPars: /* glsl */ `
      uniform int uLayerMode;
      uniform float uSeedOffset;
      uniform vec3 uAshColor;
      ${burnFieldGLSL}
      ${colorLayersGLSL}
      ${confettiGLSL}
    `,
    surface: /* glsl */ `
      void surface(inout Surface s) {
        if (vState < 1.0) {
          s.alpha = 0.0;
          return;
        }
        float tone = fract(vSeed * 0.6180339 + vRand * 4.381966);
        float hue = fract(vRand * 17.13 + vSeed) - 0.5;
        // Fine powder reads paler than the crumbs it came from.
        float fine = 1.0 - smoothstep(0.2, 0.9, vSizeClass);
        vec3 col;
        float reveal = 0.0;
        float foil = 0.0;
        if (uLayerMode == 1) {
          col = evalLayerColor(vOrigPos, vDepth, uSeedOffset) * (0.8 + 0.28 * tone);
        } else {
          col = uAshColor * (0.8 + 0.28 * tone) * mix(0.95, 1.06, fine);
          if (uLayerMode == 2) {
            // Only the outer skin of the shell crumbles grey; everything under it is paper.
            reveal = smoothstep(0.01, 0.025, vDepth);
            float b = floor(confettiBand(vOrigPos, uSeedOffset));
            // The same mix of other colours as the carved face.
            float mixIn = fract(vRand * 31.7);
            vec4 cf = confettiOf(b + (mixIn < 0.4 ? floor(mixIn / 0.08) + 1.0 : 0.0), uSeedOffset);
            foil = cf.a * reveal;
            // Fine pigment dust reads a little paler than the paper.
            vec3 paper = cf.rgb * mix(0.86 + 0.2 * tone, 1.0, cf.a) * mix(1.0, 1.12, fine);
            col = mix(col, paper, reveal);
          }
        }
        col *= vec3(1.0 + 0.08 * hue, 1.0, 1.0 - 0.08 * hue) * (1.0 - reveal) + reveal;

        s.albedo = col;
        s.roughness = mix(0.95 + 0.05 * tone, mix(0.6, 0.3, foil), reveal);
        s.metalness = foil;
        s.specular = mix(0.35, 0.6, reveal);
        // Paper sheen on both faces of a chip.
        s.sheenColor = col * mix(0.2, 0.55, reveal);
        s.sheenRoughness = mix(0.8, 0.45, reveal);
      }
    `,
  });

  const mesh = new Mesh(instGeo, material);
  mesh.frustumCulled = false;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  const smallMesh = new Mesh(smallGeo, material);
  smallMesh.frustumCulled = false;
  smallMesh.castShadow = true;
  smallMesh.receiveShadow = true;
  mesh.add(smallMesh);
  // The dust casts no shadow (displace() drops it there anyway).
  const dustMesh = new Mesh(dustGeo, material);
  dustMesh.frustumCulled = false;
  dustMesh.receiveShadow = true;
  dustMesh.userData.noShadow = true;
  mesh.add(dustMesh);

  return {
    mesh,
    material,
    count,
    uniforms: renderUniforms,
    uploadShape,
    compile,
    reset,
    step,
    readCounts,
    readRates,
    get live() {
      return live;
    },
    set live(v) {
      if (v !== live) setLive(v);
    },
    get readable() {
      return hasFloatRT && !readFailed;
    },
    setSweep(amount, dir) {
      sharedSimUniforms.uSweep.value = amount;
      if (dir) sharedSimUniforms.uSweepDir.value.copy(dir);
    },
    set fade(v) {
      renderUniforms.uFade.value = v;
    },
    get fade() {
      return renderUniforms.uFade.value;
    },
    setBounds(center, radius) {
      instGeo.boundingSphere.center.copy(center);
      instGeo.boundingSphere.radius = radius;
    },
    setAshSize(v) {
      renderUniforms.uAshSize.value = v;
    },
  };
}

export { createAshSystem };
