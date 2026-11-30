// Shared GLSL hashes, noise and the volume helpers used by the sculpture shader, the wind grid and the ash simulation.

const burnFieldGLSL = /* glsl */ `
uint pcgHash(uint v) {
  uint state = v * 747796405u + 2891336453u;
  uint word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

float hash31(ivec3 p) {
  uint h = pcgHash(uint(p.x) + pcgHash(uint(p.y) + pcgHash(uint(p.z))));
  return float(h) * (1.0 / 4294967295.0);
}

vec3 hash33(ivec3 p) {
  uint h1 = pcgHash(uint(p.x) + pcgHash(uint(p.y) + pcgHash(uint(p.z))));
  uint h2 = pcgHash(h1 ^ 0x9e3779b9u);
  uint h3 = pcgHash(h2 ^ 0x85ebca6bu);
  return vec3(h1, h2, h3) * (1.0 / 4294967295.0);
}

float valueNoise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * (3.0 - 2.0 * f);
  ivec3 ip = ivec3(i);
  float n000 = hash31(ip + ivec3(0, 0, 0));
  float n100 = hash31(ip + ivec3(1, 0, 0));
  float n010 = hash31(ip + ivec3(0, 1, 0));
  float n110 = hash31(ip + ivec3(1, 1, 0));
  float n001 = hash31(ip + ivec3(0, 0, 1));
  float n101 = hash31(ip + ivec3(1, 0, 1));
  float n011 = hash31(ip + ivec3(0, 1, 1));
  float n111 = hash31(ip + ivec3(1, 1, 1));
  return mix(
    mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y),
    mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y),
    u.z
  );
}

float fbm3(vec3 p) {
  float s = 0.0;
  float a = 0.52;
  for (int i = 0; i < 4; i++) {
    s += a * valueNoise3(p);
    p = p * 2.03 + vec3(17.3, 31.7, 11.9);
    a *= 0.5;
  }
  return s;
}
`;

const fluidAtlasGLSL = /* glsl */ `
// Node-centred volume box (min corner, edge length) to the cell-centred atlas uvw.
vec3 volumeUvw(vec3 p, vec3 boxMin, float boxSize, float G) {
  return ((p - boxMin) / boxSize * (G - 1.0) + 0.5) / G;
}

// The live volume (volume.js): live SDF, ash, dust burst, original SDF, trilinear and clamped to its edge nodes.
vec4 sampleVolume(highp sampler3D vol, vec3 uvw) {
  return texture(vol, uvw);
}
`;

// Concentric sediment strata, shared by the carved sculpture and every detached flake.
const colorLayersGLSL = /* glsl */ `
vec3 sampleLayerPalette(float t) {
  float f = fract(t) * 6.0;
  int i0 = int(floor(f)) % 6;
  float blend = smoothstep(0.76, 1.0, fract(f));
  // Muted sandstone, ochre and umber bands.
  vec3 c[6] = vec3[6](
    vec3(0.80, 0.73, 0.62),
    vec3(0.63, 0.54, 0.44),
    vec3(0.86, 0.80, 0.70),
    vec3(0.52, 0.46, 0.40),
    vec3(0.74, 0.63, 0.49),
    vec3(0.68, 0.64, 0.58)
  );
  return pow(mix(c[i0], c[(i0 + 1) % 6], blend), vec3(2.2));
}

vec3 evalLayerColor(vec3 p, float normDepth, float seedOffset) {
  // Depth rings with a gentle 3D warp.
  float warp = (valueNoise3(p * 2.6 + vec3(seedOffset * 0.3)) - 0.5) * 0.24;
  return sampleLayerPalette(normDepth * 2.4 + warp + seedOffset * 0.07);
}
`;

// Packed confetti behind the shell: wavy layers and pockets, one palette colour each (rgb, a = foil metalness).
const confettiGLSL = /* glsl */ `
uniform vec4 uConfetti[6];

float confettiBand(vec3 p, float seedOffset) {
  vec3 q = p * 1.9 + vec3(seedOffset * 0.31, seedOffset * 0.17, -seedOffset * 0.23);
  float n = valueNoise3(q) * 0.62 + valueNoise3(q * 2.3 + vec3(5.2, 1.3, 8.7)) * 0.38;
  return n * 5.0 + p.y * 2.8 + seedOffset;
}

// Colour of band b; neighbouring bands always differ, since the palette is stepped through in order.
vec4 confettiOf(float b, float seedOffset) {
  return uConfetti[int(mod(b + floor(seedOffset * 3.7), 6.0))];
}
`;

export { burnFieldGLSL, fluidAtlasGLSL, colorLayersGLSL, confettiGLSL };
