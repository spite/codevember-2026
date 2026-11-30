// The wind around the piece: a SmokeGrid over the floor with the spinning volume as obstacle and a faint dust density (w).
import { Vector3, Matrix4 } from "three";
import { SmokeGrid, gridGLSL, passHeader } from "modules/fumes/SmokeGrid.js";
import { burnFieldGLSL, fluidAtlasGLSL } from "./burnField.js";
import { FLOOR_Y } from "./sculpture.js";

// Across [-3.4, 3.4], up 5.4 from the floor; one extra row of cells under it is the solid floor.
const SPAN = 6.8;
const HEIGHT = 5.4;
const GRIDS = {
  high: { nx: 48, tx: 8, ty: 6, jacobi: 14 },
  capture: { nx: 48, tx: 8, ty: 6, jacobi: 18 },
  medium: { nx: 32, tx: 8, ty: 4, jacobi: 12 },
  low: { nx: 32, tx: 8, ty: 4, jacobi: 10 },
};
const MIN_STEP = 1 / 75;
const MAX_STEP = 1 / 30;

const UNIFORMS_GLSL = /* glsl */ `
uniform sampler2D tVolume;
uniform vec3 uVolMin;
uniform float uVolSize;
uniform float uVolG;
uniform float uVolTilesX;
uniform float uVolTilesY;
uniform mat4 uInvSculpture;
uniform vec3 uOmega;
uniform vec3 uWindDir;
uniform float uWindSpeed;
uniform float uGust;
uniform float uTime;
uniform float uTurbulence;
`;

const helpers = (floorY) => /* glsl */ `
const float FLOOR_Y = ${floorY.toFixed(4)};
vec3 windAt(vec3 p, float gustGain) {
  float fade = smoothstep(0.0, 0.18 * ${HEIGHT.toFixed(2)}, p.y - FLOOR_Y);
  return uWindDir * (uWindSpeed + uGust * gustGain) * (0.25 + 0.75 * fade);
}
`;

// Velocity of the spinning surface (xyz) and signed distance to the live volume (w, < 0 solid); the bottom row is floor.
const obstacleShader = (header) => /* glsl */ `
${header}
${fluidAtlasGLSL}
void main() {
  ivec3 c = cellOf(ivec2(gl_FragCoord.xy));
  if (c.y == 0) {
    fragColor = vec4(0.0, 0.0, 0.0, -H);
    return;
  }
  vec3 p = cellPos(c);
  vec3 lp = (uInvSculpture * vec4(p, 1.0)).xyz;
  vec3 t = (lp - uVolMin) / uVolSize;
  float sd;
  if (all(greaterThan(t, vec3(0.01))) && all(lessThan(t, vec3(0.99)))) {
    sd = sampleAtlas3D(tVolume, volumeUvw(lp, uVolMin, uVolSize, uVolG), uVolG, uVolTilesX, uVolTilesY).r - 0.03;
  } else {
    sd = max(length(max(abs(t - 0.5) - 0.49, 0.0)) * uVolSize, 0.05);
  }
  fragColor = vec4(cross(uOmega, p), sd);
}
`;

// Semi-Lagrangian advection; inflow is the prevailing wind with a little unsteady shear, so the piece sheds a wake.
const advectShader = (header) => /* glsl */ `
${header}
${burnFieldGLSL}
uniform sampler2D tState;
uniform float dt;
void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  vec4 s = texelFetch(tState, px, 0);
  vec3 g = vec3(cellOf(px)) + 0.5 - dt * s.xyz / H;
  vec4 a = sampleGrid(tState, g);
  float outside = smoothstep(0.0, 1.0, max(max(-g.x, g.x - GRID.x), max(max(-g.y, g.y - GRID.y), max(-g.z, g.z - GRID.z))));
  if (outside > 0.0) {
    vec3 p = LO + g * H;
    float speed = uWindSpeed + uGust * 1.9;
    vec3 n = p * 0.75 - uWindDir * (uTime * (0.6 + speed * 0.6));
    vec3 jitter = (vec3(valueNoise3(n), valueNoise3(n + vec3(19.3, 7.1, 11.7)), valueNoise3(n + vec3(31.7, 23.9, 5.3))) - 0.5)
      * (0.35 + 0.55 * uTurbulence) * (0.35 + speed * 0.65);
    a = mix(a, vec4(windAt(p, 1.9) + jitter, 0.0), outside);
  }
  fragColor = a;
}
`;

// Drag toward the prevailing wind, the cursor's jet and floor stir, and dust given off by the crumbling front.
const forcesShader = (header) => /* glsl */ `
${header}
${fluidAtlasGLSL}
uniform sampler2D tState;
uniform sampler2D tAdvected;
uniform sampler2D tSolid;
uniform float dt;
uniform vec3 uPointerPos;
uniform vec3 uPointerVel;
uniform float uPointerStrength;
uniform vec3 uFloorPtrPos;
uniform vec3 uFloorPtrVel;
uniform float uFloorPtrStrength;
uniform float uEmission;
uniform float uDecay;
void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  ivec3 c = cellOf(px);
  vec4 solid = texelFetch(tSolid, px, 0);
  if (solid.w < 0.0) {
    fragColor = vec4(solid.xyz, 0.0);
    return;
  }
  vec3 p = cellPos(c);
  vec4 a = texelFetch(tAdvected, px, 0);
  vec3 vel = a.xyz * exp(-0.18 * dt);
  vel += (windAt(p, 1.45) - vel) * clamp((0.35 + uGust * 0.75) * dt, 0.0, 0.45);

  if (uPointerStrength > 0.005) {
    vec3 d = p - uPointerPos;
    float jet = exp(-dot(d, d) * 1.65) * uPointerStrength;
    if (jet > 0.002) vel += (uPointerVel * 2.6 + vec3(0.0, 0.35, 0.0)) * jet * dt * 14.0;
  }
  if (uFloorPtrStrength > 0.005 && p.y < FLOOR_Y + 0.35 * ${HEIGHT.toFixed(2)}) {
    vec3 d = p - uFloorPtrPos;
    float stir = exp(-(dot(d.xz, d.xz) + d.y * d.y * 2.2) * 1.45) * uFloorPtrStrength;
    if (stir > 0.002) vel += (uFloorPtrVel * 2.2 + vec3(-d.z, 0.0, d.x) * 1.8 + vec3(0.0, 1.35, 0.0)) * stir * dt * 12.0;
  }
  float spd = length(vel);
  if (spd > 9.0) vel *= 9.0 / spd;

  float dust = a.w * exp(-dt * uDecay);
  if (solid.w < 0.25) {
    vec3 lp = (uInvSculpture * vec4(p, 1.0)).xyz;
    vec4 vol = sampleAtlas3D(tVolume, volumeUvw(lp, uVolMin, uVolSize, uVolG), uVolG, uVolTilesX, uVolTilesY);
    // Just outside the eroded front, where ash has dried: the band moves inward as the piece crumbles.
    float front = smoothstep(0.0, 0.05, vol.r) * (1.0 - smoothstep(0.08, 0.22, vol.r));
    dust += dt * uEmission * (vol.g * front + vol.b);
  }
  // Kept faint: confinement grows with density, up to 1.3x here.
  fragColor = vec4(vel, min(dust, 0.12));
}
`;

const fillShader = (header) => /* glsl */ `
${header}
uniform vec3 uFill;
void main() {
  fragColor = vec4(uFill, 0.0);
}
`;

const _inv = new Matrix4();

function createFluidSolver(renderer, volume, quality = "high") {
  const spec = GRIDS[quality] ?? GRIDS.high;
  const cell = SPAN / spec.nx;
  const ny = Math.ceil(HEIGHT / cell) + 1;
  const lo = new Vector3(-SPAN / 2, FLOOR_Y - cell, -SPAN / 2);
  const grid = { nx: spec.nx, ny, nz: spec.nx, tx: spec.tx, ty: spec.ty, cell, lo };
  const box = { min: lo.clone(), size: new Vector3(grid.nx, grid.ny, grid.nz).multiplyScalar(cell) };

  const shared = {
    tVolume: { value: volume.texture },
    uVolMin: { value: volume.box.min },
    uVolSize: { value: volume.box.size },
    uVolG: { value: volume.G },
    uVolTilesX: { value: volume.tilesX },
    uVolTilesY: { value: volume.tilesY },
    uInvSculpture: { value: new Matrix4() },
    uOmega: { value: new Vector3() },
    uWindDir: { value: new Vector3(1, 0, 0) },
    uWindSpeed: { value: 0.9 },
    uGust: { value: 0 },
    uTime: { value: 0 },
    uTurbulence: { value: 1 },
  };
  const forces = {
    uPointerPos: { value: new Vector3(0, -100, 0) },
    uPointerVel: { value: new Vector3() },
    uPointerStrength: { value: 0 },
    uFloorPtrPos: { value: new Vector3(0, -100, 0) },
    uFloorPtrVel: { value: new Vector3() },
    uFloorPtrStrength: { value: 0 },
    uEmission: { value: 0.2 },
    uDecay: { value: 0.35 },
  };
  const header = passHeader(gridGLSL(grid, { uniforms: UNIFORMS_GLSL, helpers: helpers(FLOOR_Y) }));
  const sim = new SmokeGrid({
    grid,
    header,
    shared,
    jacobi: spec.jacobi,
    obstacle: { fragmentShader: obstacleShader(header) },
    advect: { fragmentShader: advectShader(header) },
    forces: { fragmentShader: forcesShader(header), uniforms: forces },
  });
  const fillMat = sim.passes.advect.clone();
  fillMat.fragmentShader = fillShader(header);
  fillMat.uniforms = { ...shared, uFill: { value: new Vector3() } };

  // Lookups for other shaders, in world space: GLSL sampling this grid's atlas.
  const sampleGLSL = /* glsl */ `
const vec3 FLUID_LO = vec3(${lo.x.toFixed(3)}, ${lo.y.toFixed(3)}, ${lo.z.toFixed(3)});
const vec3 FLUID_GRID = vec3(${grid.nx}, ${grid.ny}, ${grid.nz});
const float FLUID_H = ${cell.toFixed(4)};
// Velocity (xyz) and dust density (w).
vec4 fluidSample(sampler2D t, vec3 p) {
  vec3 g = clamp((p - FLUID_LO) / FLUID_H, vec3(0.5), FLUID_GRID - 0.5);
  float z = g.z - 0.5;
  int z0 = int(floor(z));
  int z1 = min(z0 + 1, ${grid.nz - 1});
  vec2 inv = 1.0 / vec2(${grid.nx * grid.tx}.0, ${grid.ny * grid.ty}.0);
  vec4 a = textureLod(t, (g.xy + vec2((z0 % ${grid.tx}) * ${grid.nx}, (z0 / ${grid.tx}) * ${grid.ny})) * inv, 0.0);
  vec4 b = textureLod(t, (g.xy + vec2((z1 % ${grid.tx}) * ${grid.nx}, (z1 / ${grid.tx}) * ${grid.ny})) * inv, 0.0);
  return mix(a, b, z - float(z0));
}
vec3 fluidVelocity(sampler2D t, vec3 p) {
  return fluidSample(t, p).xyz;
}
`;

  let owed = 0;

  function reset(windDir, windSpeed) {
    const prev = renderer.getRenderTarget();
    sim.clear(renderer);
    fillMat.uniforms.uFill.value.copy(windDir).multiplyScalar(windSpeed * 0.75);
    sim.fill(renderer, fillMat);
    renderer.setRenderTarget(prev);
    owed = 0;
  }

  // Fixed steps of 1/75 to 1/30 s whatever the frame rate, at most two a frame.
  function step(dt, time, state) {
    if (dt <= 0) return;
    owed = Math.min(owed + dt, 2 * MAX_STEP);
    if (owed < MIN_STEP) return;
    shared.tVolume.value = volume.texture;
    shared.uVolSize.value = volume.box.size;
    shared.uInvSculpture.value.copy(_inv.copy(state.sculptureMatrix).invert());
    shared.uOmega.value.set(0, state.spin, 0);
    shared.uWindDir.value.copy(state.windDir);
    shared.uWindSpeed.value = state.windSpeed;
    shared.uGust.value = state.gust;
    shared.uTime.value = time;
    shared.uTurbulence.value = state.turbulence;
    sim.passes.confine.uniforms.vorticity.value = (1.6 + state.turbulence * 2.8) / 0.3;
    forces.uPointerPos.value.copy(state.pointerPos);
    forces.uPointerVel.value.copy(state.pointerVel);
    forces.uPointerStrength.value = state.pointerStrength;
    forces.uFloorPtrPos.value.copy(state.floorPtrPos);
    forces.uFloorPtrVel.value.copy(state.floorPtrVel);
    forces.uFloorPtrStrength.value = state.floorPtrStrength;

    const prev = renderer.getRenderTarget();
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    const n = Math.ceil(owed / MAX_STEP - 1e-6);
    sim.dt.value = owed / n;
    for (let i = 0; i < n; i++) sim.step(renderer);
    owed = 0;
    renderer.autoClear = autoClear;
    renderer.setRenderTarget(prev);
  }

  return {
    grid,
    box,
    sampleGLSL,
    sim,
    // Velocity (xyz) and dust density (w) per cell.
    get velocityTexture() {
      return sim.texture;
    },
    compile: () => sim.compile(renderer, [fillMat]),
    reset,
    step,
  };
}

export { createFluidSolver };
