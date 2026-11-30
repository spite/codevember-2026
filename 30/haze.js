// Fine dust haze: marches the wind grid's dust density (fluid.js, w) along each pixel's ray, in front of the scene.
// The march runs at half resolution; a depth-aware upsample composites it over the full-resolution image.
import { WebGLRenderTarget, RawShaderMaterial, GLSL3, Mesh, Scene, OrthographicCamera, BufferGeometry, BufferAttribute, HalfFloatType, NearestFilter, NoColorSpace, Color, Matrix4, Vector2, Vector3 } from "three";
import { fullscreenVertex } from "shaders/pipeline/copy.js";
import { globalUniforms } from "modules/pipeline/uniforms.js";
import { FLOOR_Y } from "./sculpture.js";

// Distance along the view ray to the scene at uv.
const sceneRayGLSL = /* glsl */ `
float sceneRay(vec2 uv, out vec3 ro, out vec3 rd) {
  float d = texture(tDepth, uv).r;
  vec4 vp = invProj * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  vp /= vp.w;
  ro = camWorld[3].xyz;
  rd = mat3(camWorld) * vp.xyz;
  float t = length(rd);
  rd /= t;
  return t;
}
`;

// Out: x, y = the light scattered toward the eye as weights of the shade and lit colours, z = transmittance, w = scene distance.
const marchFragment = (sampleGLSL, steps) => /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D tDepth;
uniform sampler2D tFluid;
uniform mat4 invProj;
uniform mat4 camWorld;
uniform vec3 boxMin;
uniform vec3 boxMax;
uniform float density;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
${sampleGLSL}
${sceneRayGLSL}
void main() {
  vec3 ro, rd;
  float sceneT = sceneRay(vUv, ro, rd);
  vec3 inv = 1.0 / (rd + vec3(1e-6));
  vec3 t0 = (boxMin - ro) * inv;
  vec3 t1 = (boxMax - ro) * inv;
  vec3 tn = min(t0, t1);
  vec3 tf = max(t0, t1);
  float a = max(max(tn.x, tn.y), max(tn.z, 0.0));
  float b = min(min(tf.x, tf.y), min(tf.z, sceneT));
  if (b <= a) {
    outColor = vec4(0.0, 0.0, 1.0, sceneT);
    return;
  }
  // Interleaved-gradient jitter: fewer steps without banding.
  float j = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  float dt = (b - a) / float(${steps});
  float tau = 0.0;
  vec2 light = vec2(0.0);
  for (int i = 0; i < ${steps}; i++) {
    vec3 p = ro + rd * (a + (float(i) + j) * dt);
    // Saturates, so the thick dust of a collapse stays a veil rather than a cloud.
    float w = max(fluidSample(tFluid, p).w, 0.0);
    // Hangs low over the floor and heap, and thins out toward the grid's side and top faces so they never show.
    float low = smoothstep(${(FLOOR_Y + 1.6).toFixed(3)}, ${(FLOOR_Y + 0.1).toFixed(3)}, p.y);
    vec3 e3 = min(p - boxMin, boxMax - p);
    float edge = smoothstep(0.0, 0.7, min(min(e3.x, e3.z), boxMax.y - p.y));
    float rho = w / (w + 0.004) * density * dt * low * (0.35 + 0.65 * low) * edge;
    // Dust lower down sits in the heap's shade; lit from the key side otherwise.
    float lit = smoothstep(${FLOOR_Y.toFixed(3)}, ${(FLOOR_Y + 0.75).toFixed(3)}, p.y);
    light += vec2(1.0 - lit, lit) * rho * exp(-tau);
    tau += rho;
  }
  outColor = vec4(light, exp(-tau), sceneT);
}
`;

const compositeFragment = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D tScene;
uniform sampler2D tDepth;
uniform sampler2D tHaze;
uniform mat4 invProj;
uniform mat4 camWorld;
uniform vec2 hazeSize;
uniform vec3 litColor;
uniform vec3 shadeColor;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
${sceneRayGLSL}
void main() {
  vec4 c = texture(tScene, vUv);
  vec3 ro, rd;
  float sceneT = sceneRay(vUv, ro, rd);
  // Bilinear over the four nearest half-res texels, each weighted down where its depth differs from this pixel's.
  vec2 hp = vUv * hazeSize - 0.5;
  ivec2 base = ivec2(floor(hp));
  vec2 f = hp - vec2(base);
  ivec2 hi = ivec2(hazeSize) - 1;
  vec4 sum = vec4(0.0);
  float wsum = 0.0;
  vec4 best = vec4(0.0, 0.0, 1.0, 0.0);
  float bestErr = 1e20;
  for (int k = 0; k < 4; k++) {
    ivec2 o = ivec2(k & 1, k >> 1);
    vec4 h = texelFetch(tHaze, clamp(base + o, ivec2(0), hi), 0);
    float bw = (o.x == 1 ? f.x : 1.0 - f.x) * (o.y == 1 ? f.y : 1.0 - f.y);
    float err = abs(h.w - sceneT) / (0.03 * sceneT + 0.01);
    float w = bw / (1.0 + err * err);
    sum += h * w;
    wsum += w;
    if (err < bestErr) {
      bestErr = err;
      best = h;
    }
  }
  vec4 h = wsum > 1e-3 ? sum / wsum : best;
  outColor = vec4(c.rgb * h.z + shadeColor * h.x + litColor * h.y, c.a);
}
`;

const fadeFragment = /* glsl */ `
precision highp float;
uniform sampler2D tScene;
uniform sampler2D tEmpty;
uniform float amount;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
void main() {
  vec4 c = texture(tScene, vUv);
  outColor = vec4(mix(texture(tEmpty, vUv).rgb, c.rgb, amount), c.a);
}
`;

// A new piece fades in as a cross-fade of the whole lit frame (piece, shadow, AO) over the empty studio kept from
// just before it.
class FadeInPass {
  constructor(renderer) {
    this.renderer = renderer;
    const rt = { type: HalfFloatType, minFilter: NearestFilter, magFilter: NearestFilter, colorSpace: NoColorSpace, depthBuffer: false };
    this.empty = new WebGLRenderTarget(1, 1, rt);
    this.target = new WebGLRenderTarget(1, 1, rt);
    this.uniforms = { tScene: { value: null }, tEmpty: { value: this.empty.texture }, amount: { value: 1 } };
    const common = { glslVersion: GLSL3, vertexShader: fullscreenVertex, uniforms: this.uniforms, depthTest: false, depthWrite: false };
    this.mixMaterial = new RawShaderMaterial({ ...common, fragmentShader: fadeFragment });
    this.copyMaterial = new RawShaderMaterial({ ...common, fragmentShader: fadeFragment.replace("texture(tEmpty, vUv).rgb", "c.rgb") });
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.mesh = new Mesh(geometry, this.mixMaterial);
    this.mesh.frustumCulled = false;
    this.scene = new Scene();
    this.scene.add(this.mesh);
    this.camera = new OrthographicCamera();
  }

  compile() {
    return Promise.all(
      [this.mixMaterial, this.copyMaterial].map((m) => {
        this.mesh.material = m;
        return this.renderer.compileAsync(this.scene, this.camera);
      }),
    );
  }

  _draw(material, target) {
    const r = this.renderer;
    const prev = r.getRenderTarget();
    this.mesh.material = material;
    r.setRenderTarget(target);
    r.render(this.scene, this.camera);
    r.setRenderTarget(prev);
  }

  // amount < 0 keeps this frame as the empty studio; 0..1 fades the piece in over it; 1 passes the frame through.
  render(hdr, { width, height }, amount) {
    if (amount >= 1) return hdr;
    for (const t of [this.empty, this.target]) if (t.width !== width || t.height !== height) t.setSize(width, height);
    this.uniforms.tScene.value = hdr;
    if (amount < 0) {
      this._draw(this.copyMaterial, this.empty);
      return hdr;
    }
    this.uniforms.amount.value = amount;
    this._draw(this.mixMaterial, this.target);
    return this.target.texture;
  }
}

class HazePass {
  constructor(renderer, fluid, quality = "high") {
    this.renderer = renderer;
    this.fluid = fluid;
    this.ashColor = new Color(0.6, 0.6, 0.6);
    this.strength = 0;
    const rt = { type: HalfFloatType, minFilter: NearestFilter, magFilter: NearestFilter, colorSpace: NoColorSpace, depthBuffer: false };
    this.half = new WebGLRenderTarget(1, 1, rt);
    this.target = new WebGLRenderTarget(1, 1, rt);
    const box = fluid.box;
    this.uniforms = {
      tScene: { value: null },
      tDepth: { value: null },
      tFluid: { value: null },
      tHaze: { value: this.half.texture },
      hazeSize: { value: new Vector2(1, 1) },
      invProj: { value: new Matrix4() },
      camWorld: { value: new Matrix4() },
      boxMin: { value: box.min.clone() },
      boxMax: { value: box.min.clone().add(box.size) },
      density: { value: 0.1 },
      litColor: { value: new Vector3() },
      shadeColor: { value: new Vector3() },
    };
    const steps = quality === "high" || quality === "capture" ? 18 : 12;
    const common = { glslVersion: GLSL3, vertexShader: fullscreenVertex, uniforms: this.uniforms, depthTest: false, depthWrite: false };
    this.marchMaterial = new RawShaderMaterial({ ...common, fragmentShader: marchFragment(fluid.sampleGLSL, steps) });
    this.compositeMaterial = new RawShaderMaterial({ ...common, fragmentShader: compositeFragment });
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.mesh = new Mesh(geometry, this.marchMaterial);
    this.mesh.frustumCulled = false;
    this.scene = new Scene();
    this.scene.add(this.mesh);
    this.camera = new OrthographicCamera();
  }

  compile() {
    return Promise.all(
      [this.marchMaterial, this.compositeMaterial].map((m) => {
        this.mesh.material = m;
        return this.renderer.compileAsync(this.scene, this.camera);
      }),
    );
  }

  render(hdr, { depthTexture, camera, width, height }) {
    if (this.strength <= 0) return hdr;
    const hw = Math.max(1, Math.ceil(width / 2));
    const hh = Math.max(1, Math.ceil(height / 2));
    if (this.target.width !== width || this.target.height !== height) this.target.setSize(width, height);
    if (this.half.width !== hw || this.half.height !== hh) this.half.setSize(hw, hh);
    const u = this.uniforms;
    u.tScene.value = hdr;
    u.tDepth.value = depthTexture;
    u.tFluid.value = this.fluid.velocityTexture;
    u.hazeSize.value.set(hw, hh);
    u.invProj.value.copy(camera.projectionMatrixInverse);
    u.camWorld.value.copy(camera.matrixWorld);
    u.density.value = 0.07 * this.strength;
    // Dust in air scatters some of the key and the ambient, in the ash's colour.
    const g = globalUniforms;
    const key = g.lightColor.value;
    const amb = g.shIrradiance.value[0];
    const e = g.envIntensity.value;
    const ash = this.ashColor;
    u.shadeColor.value.set(ash.r * amb.x * e * 0.9, ash.g * amb.y * e * 0.9, ash.b * amb.z * e * 0.9);
    const keyLum = 0.2126 * key.r + 0.7152 * key.g + 0.0722 * key.b;
    u.litColor.value.set(ash.r, ash.g, ash.b).multiplyScalar(keyLum * 0.07).add(u.shadeColor.value);
    const r = this.renderer;
    const prev = r.getRenderTarget();
    this.mesh.material = this.marchMaterial;
    r.setRenderTarget(this.half);
    r.render(this.scene, this.camera);
    this.mesh.material = this.compositeMaterial;
    r.setRenderTarget(this.target);
    r.render(this.scene, this.camera);
    r.setRenderTarget(prev);
    return this.target.texture;
  }
}

export { HazePass, FadeInPass };
