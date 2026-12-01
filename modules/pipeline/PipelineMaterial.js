import { ShaderMaterial, Color, Matrix4, FrontSide, GLSL3 } from "three";
import { globalUniforms } from "./uniforms.js";
import { shGLSL } from "./studio.js";
import { shadowChunk } from "shaders/pipeline/shadow.js";
import { giChunk } from "shaders/pipeline/gi.js";
import { ssrChunk } from "shaders/pipeline/ssr.js";
import { brdf } from "shaders/pipeline/brdf.js";
import { octahedral } from "shaders/pipeline/octahedral.js";

// Which userData matrix the prepass treats as "previous"; the motion blur pass switches it to the shutter's.
const prevMatrixSource = { key: "prevMatrixWorld" };

const VARIANT_DEFINES = {
  color: "PIPELINE_COLOR",
  prepass: "PIPELINE_PREPASS",
  shadow: "PIPELINE_SHADOW",
  depth: "PIPELINE_DEPTH",
};

function varyingDecls(varyings, qualifier) {
  return Object.entries(varyings).map(([name, type]) => `${qualifier} ${type} ${name};`).join("\n");
}

function vertexShader({ vertexPars, vertex, vertexMain, varyings }) {
  return /* glsl */ `
#ifdef PIPELINE_INVARIANT
invariant gl_Position;
#endif
uniform mat4 prevModelMatrix;
uniform mat4 prevViewProjection;
uniform float time;
#ifdef PIPELINE_PREPASS
uniform float prevTime;
#if defined(USE_INSTANCING) && defined(PIPELINE_PREV_INSTANCING)
in mat4 prevInstanceMatrix;
#endif
#endif

out vec3 vObjectPosition;
out vec3 vObjectNormal;
out vec3 vWorldPosition;
out vec3 vWorldNormal;
out vec2 vUv;
out vec3 vColor;
#ifdef PIPELINE_PREPASS
out vec4 vCurrClip;
out vec4 vPrevClip;
#endif
${varyingDecls(varyings, "out")}

// True while displace() computes the previous pose for velocity (prepass only).
bool pipelinePrevPose = false;

#if defined(PIPELINE_PREPASS) && defined(PIPELINE_DISPLACE)
// Lets the prepass re-run displace() at prevTime for velocity.
float pipelineCurrentTime() { return time; }
float pipelineTime;
#define time pipelineTime
#endif

${vertexPars}
${vertex}

void main() {
#if defined(PIPELINE_PREPASS) && defined(PIPELINE_DISPLACE)
  pipelineTime = pipelineCurrentTime();
#endif
  vec3 p = position;
  vec3 n = normal;
#ifdef PIPELINE_DISPLACE
  p = displace(p, n);
#endif
  vObjectPosition = p;
  vObjectNormal = n;
  vUv = uv;
#ifdef USE_COLOR
  vColor = color.rgb;
#else
  vColor = vec3(1.0);
#endif
#ifdef USE_INSTANCING_COLOR
  vColor *= instanceColor;
#endif

  vec4 local = vec4(p, 1.0);
#ifdef USE_INSTANCING
  local = instanceMatrix * local;
  mat3 im = mat3(instanceMatrix);
  n = im * (n / vec3(dot(im[0], im[0]), dot(im[1], im[1]), dot(im[2], im[2])));
#endif
  vec4 world = modelMatrix * local;
  vWorldPosition = world.xyz;
  // normalMatrix is the inverse transpose of modelView; the view rotation cancels out.
  vWorldNormal = normalize(transpose(mat3(viewMatrix)) * (normalMatrix * n));
  gl_Position = projectionMatrix * viewMatrix * world;
#ifdef PIPELINE_PREPASS
  vCurrClip = gl_Position;
  vec4 prevLocal = vec4(position, 1.0);
  #ifdef PIPELINE_DISPLACE
  vec3 prevNormal = normal;
  pipelineTime = prevTime;
  pipelinePrevPose = true;
  prevLocal.xyz = displace(prevLocal.xyz, prevNormal);
  pipelinePrevPose = false;
  pipelineTime = pipelineCurrentTime();
  #endif
  #if defined(USE_INSTANCING) && defined(PIPELINE_PREV_INSTANCING)
  prevLocal = prevInstanceMatrix * prevLocal;
  #elif defined(USE_INSTANCING)
  prevLocal = instanceMatrix * prevLocal;
  #endif
  vPrevClip = prevViewProjection * prevModelMatrix * prevLocal;
#endif
  ${vertexMain}
}
`;
}

function fragmentShader({ fragmentPars, surface, varyings, fragmentPrelude = "" }) {
  return /* glsl */ `
uniform vec2 resolution;
uniform mat4 projectionMatrixInverse;
uniform mat4 viewMatrixInverse;
uniform mat4 prevViewProjection;
uniform vec2 jitter;
uniform float time;
uniform float frame;
uniform samplerCube envMap;
uniform float envMapMaxLod;
uniform float envIntensity;
uniform mat3 envRotation;
uniform vec3 shIrradiance[9];
uniform vec3 lightDirection;
uniform vec3 lightColor;
uniform float lightSpecular;
uniform float lightAngularSize;
uniform float lightSheen;
uniform float specularShadow;
uniform float aoIntensity;
uniform float giIntensity;
uniform vec3 aoColor;
uniform float aoPower;
uniform float aoDirect;
uniform float aoMin;
uniform float aoMultiBounce;
uniform vec4 occluders[16];
uniform int occluderCount;
uniform float occluderStrength;
uniform float occluderReach;
uniform sampler2D shadowMask;
uniform float shadowMaskEnabled;
uniform float pipelineDebug;

uniform vec3 baseColor;
uniform float roughness;
uniform float metalness;
uniform float sheen;
uniform vec3 sheenColor;
uniform float sheenRoughness;
uniform vec3 emissive;
uniform float opacity;
uniform vec3 transmission;
#ifdef PIPELINE_CLEARCOAT
uniform float clearcoat;
uniform float clearcoatRoughness;
#endif

in vec3 vObjectPosition;
in vec3 vObjectNormal;
in vec3 vWorldPosition;
in vec3 vWorldNormal;
in vec2 vUv;
in vec3 vColor;
#ifdef PIPELINE_PREPASS
in vec4 vCurrClip;
in vec4 vPrevClip;
#endif
${varyingDecls(varyings, "in")}

layout(location = 0) out vec4 outColor;
${fragmentPrelude}

struct Surface {
  vec3 albedo;
  float alpha;
  float roughness;
  float metalness;
  vec3 normal;
  vec3 emissive;
  vec3 sheenColor;
  float sheenRoughness;
  float occlusion;
  vec3 transmission; // thin-sheet diffuse transmission (light through the back face)
  float specular; // scales the dielectric F0 (1 = 0.04)
  float transmissionOcclusion; // thinSheet only: how open the far side is to the environment
  float transmissionForward; // thinSheet only: Henyey-Greenstein g of the key light through the sheet (0 = diffuse)
  float anisotropy; // anisotropy only: -1..1, stretches the highlight along anisotropyDirection (> 0) or across it
  vec3 anisotropyDirection; // anisotropy only: world-space direction in the surface plane
  float fiber; // thinSheet only: 0..1, how much the key lights the sheet as round fibres along fiberAxis (edge-on vanes)
  vec3 fiberAxis; // thinSheet only: world-space fibre direction
  float shadow; // opt-in key visibility, 0..1, used instead of the per-pixel shadow lookup (< 0: look it up, the default)
  float clearcoat; // clearcoat only: 0..1, strength of a glossy dielectric layer over the surface (lacquer, glaze)
  float clearcoatRoughness; // clearcoat only
  vec3 clearcoatNormal; // clearcoat only: world space, the geometric normal by default (smooth over a bumpy base)
};

#ifdef PIPELINE_FRAG_HIT
// Opt-in (fragmentHit: true): the material finds its own surface in pipelineFragHit() and every pass takes its depth.
#ifndef PIPELINE_PROJECTION_MATRIX
#define PIPELINE_PROJECTION_MATRIX
uniform mat4 projectionMatrix;
#endif
uniform mat4 modelMatrix;
uniform mat4 prevModelMatrix;
float pipelineFragZ = 0.0;
#define PIPELINE_FRAG_Z pipelineFragZ
#endif

#if defined(PIPELINE_DENOISED_SHADOWS) && (defined(OPAQUE) || defined(ALPHA_TO_COVERAGE))
// With the denoised mask, getShadow only fills the mask's rare gaps; a small kernel keeps the main shader light.
#define SHADOW_BLOCKER_SAMPLES 8
#define SHADOW_PCF_SAMPLES 8
#endif
${shadowChunk}
${giChunk}
#ifdef PIPELINE_SSR
${ssrChunk}
#endif
${brdf}
${octahedral}
${shGLSL}

// Visibility from the analytic sphere occluders (Quilez sphere AO), faded out by occluderReach * r.
float sphereOcclusion(vec3 p, vec3 n) {
  float vis = 1.0;
  for (int i = 0; i < 16; i++) {
    if (i >= occluderCount) break;
    vec4 o = occluders[i];
    vec3 D = o.xyz - p;
    float d = length(D);
    float r = max(o.w, 1e-6);
    // Points deep inside the sphere (the occluder's own surface) are left alone; contact at d ~ r is not.
    float outside = smoothstep(0.3 * r, 0.6 * r, d);
    float occ = (r * r) / max(d * d, r * r) * clamp(dot(n, D / max(d, 1e-4)), 0.0, 1.0);
    occ *= outside * (1.0 - smoothstep(0.5 * occluderReach * r, occluderReach * r, d));
    vis *= o.w > 0.0 ? exp(-occ * occluderStrength) : 1.0;
  }
  return vis;
}

${fragmentPars}
${surface}

void main() {
#ifdef PIPELINE_FRAG_HIT
  // World and object-space hit and world normal; the material discards a miss.
  vec3 hitWorld, hitLocal, hitNormal;
  pipelineFragHit(hitWorld, hitLocal, hitNormal);
  vec4 hitClip = projectionMatrix * viewMatrix * vec4(hitWorld, 1.0);
  pipelineFragZ = clamp(hitClip.z / hitClip.w * 0.5 + 0.5, 0.0, 1.0);
  gl_FragDepth = pipelineFragZ;
#endif
#ifdef FLAT_SHADED
  vec3 N = normalize(cross(dFdx(vWorldPosition), dFdy(vWorldPosition)));
#else
  vec3 N = normalize(vWorldNormal);
  #ifdef FLIP_SIDED
  N = -N;
  #endif
  #ifdef DOUBLE_SIDED
  N *= gl_FrontFacing ? 1.0 : -1.0;
  #endif
#endif
#ifdef PIPELINE_FRAG_HIT
  N = hitNormal;
#endif

  Surface s;
  s.albedo = baseColor * vColor;
  s.alpha = opacity;
  s.roughness = roughness;
  s.metalness = metalness;
  s.normal = N;
  s.emissive = emissive;
  s.sheenColor = sheenColor * sheen;
  s.sheenRoughness = sheenRoughness;
  s.occlusion = 1.0;
  s.transmission = transmission;
  s.specular = 1.0;
  s.transmissionOcclusion = 1.0;
  s.transmissionForward = 0.0;
  s.anisotropy = 0.0;
  s.anisotropyDirection = vec3(1.0, 0.0, 0.0);
  s.fiber = 0.0;
  s.fiberAxis = vec3(1.0, 0.0, 0.0);
  s.shadow = -1.0;
#ifdef PIPELINE_CLEARCOAT
  s.clearcoat = clearcoat;
  s.clearcoatRoughness = clearcoatRoughness;
#else
  s.clearcoat = 0.0;
  s.clearcoatRoughness = 0.0;
#endif
  s.clearcoatNormal = N;
#ifdef PIPELINE_SURFACE
  surface(s);
#endif

#if defined(PIPELINE_SHADOW)
  #ifdef PIPELINE_STOCHASTIC_SHADOW
  // Opt-in: alpha is the chance of blocking the light, drawn afresh every frame (interleaved gradient noise), so
  // the filtered, denoised shadow converges to partial shadows that multiply through stacked layers.
  vec2 shadowNoiseP = gl_FragCoord.xy + 5.588238 * mod(frame, 64.0);
  if (s.alpha <= fract(52.9829189 * fract(dot(shadowNoiseP, vec2(0.06711056, 0.00583715))))) discard;
  #else
  if (s.alpha < 0.5) discard;
  #endif
  // The shadow map's raw depth (ShadowPass).
  #ifdef PIPELINE_FRAG_HIT
  outColor = vec4(pipelineFragZ);
  #else
  outColor = vec4(gl_FragCoord.z);
  #endif
#elif defined(PIPELINE_DEPTH)
  // Pipeline depthPrepass: depth only, with the main pass's own cutout.
  if (s.alpha < 0.5) discard;
  outColor = vec4(0.0);
#elif defined(PIPELINE_PREPASS)
  if (s.alpha < 0.5) discard;
  vec3 nv = normalize(mat3(viewMatrix) * normalize(s.normal));
  #ifdef PIPELINE_FRAG_HIT
  vec4 hitPrevClip = prevViewProjection * prevModelMatrix * vec4(hitLocal, 1.0);
  vec2 velocity = (hitClip.xy / hitClip.w - jitter) - hitPrevClip.xy / hitPrevClip.w;
  #else
  vec2 velocity = (vCurrClip.xy / vCurrClip.w - jitter) - vPrevClip.xy / vPrevClip.w;
  #endif
  outColor = vec4(octEncode(nv), velocity);
#else
  #ifdef OPAQUE
  if (s.alpha < 0.5) discard;
  #endif
  #ifdef ALPHA_TO_COVERAGE
  // Opt-in (alphaToCoverage: true): alpha becomes MSAA coverage; opaque otherwise.
  if (s.alpha < 0.02) discard;
  #endif
  #ifdef PIPELINE_FRAG_HIT
  vec3 P = hitWorld;
  #else
  vec3 P = vWorldPosition;
  #endif
  vec3 n = normalize(s.normal);
  vec3 V = isOrthographic
    ? normalize(vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]))
    : normalize(cameraPosition - P);
  float rough = clamp(s.roughness, 0.03, 1.0);
  float alpha = rough * rough;
  float metal = clamp(s.metalness, 0.0, 1.0);
  vec3 diffuseColor = s.albedo * (1.0 - metal);
  vec3 f0 = mix(vec3(0.04 * s.specular), s.albedo, metal);
  float NdotV = clamp(dot(n, V), 1e-4, 1.0);
  float sheenScale = 1.0 - 0.157 * pipelineMax3(s.sheenColor);
  float sheenRough = clamp(s.sheenRoughness, 0.07, 1.0);

  // Direct key light; lightColor is irradiance, so diffuse = lightColor * NdotL * albedo / pi.
  vec3 L = normalize(lightDirection);
  vec3 H = normalize(L + V);
  // A geometric back face gets no key beyond a short fade, even where the shading normal tilts toward it.
  #if defined(PIPELINE_THIN_SHEET)
  // Thin sheets: near the terminator the lighting follows the geometric normal, so the front and back terms meet.
  vec3 nl = normalize(mix(N, n, smoothstep(0.0, 0.25, abs(dot(N, L)))));
  float NdotL = max(dot(nl, L), 0.0) * step(0.0, dot(N, L));
  if (s.fiber > 0.0) {
    // A sheet of round fibres seen edge-on is still lit: each fibre's visible half faces the key by how close the key
    // and the eye are round the fibre (Kajiya-Kay diffuse, the lit fraction of the visible side).
    vec3 A = normalize(s.fiberAxis);
    vec3 Lp = L - dot(L, A) * A, Vp = V - dot(V, A) * A;
    float fl = length(Lp) * (0.5 + 0.5 * dot(Lp, Vp) / max(length(Lp) * length(Vp), 1e-4));
    NdotL = mix(NdotL, fl, clamp(s.fiber, 0.0, 1.0));
  }
  #elif defined(PIPELINE_SOFT_TERMINATOR)
  // Opt-in: fades it over the terminator instead, for strong per-pixel relief.
  float NdotL = clamp(dot(n, L), 0.0, 1.0) * smoothstep(-0.25, 0.15, dot(N, L));
  #else
  // Fades over a short band past the geometric terminator instead of cutting there: identical wherever the
  // shading normal is the geometric one, and no hard line where a normal map tilts toward the key past it.
  float NdotL = clamp(dot(n, L), 0.0, 1.0) * smoothstep(-0.2, 0.0, dot(N, L));
  #endif
  float NdotH = clamp(dot(n, H), 0.0, 1.0);
  float VdotH = clamp(dot(V, H), 0.0, 1.0);
  #if defined(OPAQUE) || defined(ALPHA_TO_COVERAGE)
  // The shadow mask and GI share one set of upsampling weights.
  float zTol = giDepthTolerance();
  GIUpsample giU = GIUpsample(ivec2(0), ivec2(0), ivec2(0), ivec2(0), vec4(0.0), 0.0);
  if (shadowMaskEnabled > 0.5 || giEnabled > 0.5) giU = giUpsampleWeights(N, zTol);
  // Pixels the half-res mask has no match for (thin geometry) trace their own shadow.
  float shadow = s.shadow;
  if (s.shadow < 0.0) {
    float maskMatch = 0.0;
    shadow = 1.0;
    if (shadowMaskEnabled > 0.5) {
      shadow = giUpsampleApply(shadowMask, giU).a;
      maskMatch = giU.match;
    }
    #ifdef PIPELINE_THIN_SHEET
    // Thin sheets seen edge-on rarely match the half-res mask: their fallback is the noise-free kernel (the noisy
    // PCSS read shows as grain without the mask's denoising), from the side the light reaches.
    if (maskMatch < 0.05) {
      vec3 nf = shadowTwoSided > 0.5 && dot(n, L) < 0.0 ? -n : n;
      shadow = getShadowFixed(P, nf, max(4.0, shadowMinTexels));
    }
    #else
    if (maskMatch < 0.05) shadow = getShadow(P, N);
    #endif
  }
  #else
  float shadow = s.shadow >= 0.0 ? s.shadow : getShadow(P, N);
  #endif
  vec3 E = lightColor * NdotL * shadow;
  #ifdef PIPELINE_ANISOTROPY
  // Opt-in anisotropic GGX (Burley / Filament): roughness grows along the anisotropy direction.
  vec3 aT = normalize(s.anisotropyDirection - dot(s.anisotropyDirection, n) * n);
  vec3 aB = cross(n, aT);
  float at = max(alpha * (1.0 + s.anisotropy), 0.002);
  float ab = max(alpha * (1.0 - s.anisotropy), 0.002);
  float ToH = dot(aT, H), BoH = dot(aB, H), ToV = dot(aT, V), BoV = dot(aB, V), ToL = dot(aT, L), BoL = dot(aB, L);
  float aD = ToH * ToH / (at * at) + BoH * BoH / (ab * ab) + NdotH * NdotH;
  float D_a = 1.0 / (PIPELINE_PI * at * ab * aD * aD);
  float V_a = 0.5 / max(NdotL * length(vec3(at * ToV, ab * BoV, NdotV)) + NdotV * length(vec3(at * ToL, ab * BoL, NdotL)), 1e-5);
  vec3 directSpecular = E * F_Schlick(VdotH, f0) * D_a * V_a * lightSpecular;
  #else
  // Opt-in area key: the lobe widened by the softbox's angular size (GGX stays normalised, so the energy holds).
  float aKey = lightAngularSize > 0.0 ? clamp(alpha + 0.5 * lightAngularSize, 0.0, 1.0) : alpha;
  vec3 directSpecular = E * F_Schlick(VdotH, f0) * D_GGX(NdotH, aKey) * V_SmithGGXCorrelated(alpha, NdotV, NdotL) * lightSpecular;
  #endif
  vec3 directDiffuse = E * diffuseColor * PIPELINE_INV_PI;
  bool hasSheen = pipelineMax3(s.sheenColor) > 0.0;
  vec3 directSheen = vec3(0.0);
  if (hasSheen) directSheen = E * s.sheenColor * D_Charlie(sheenRough, NdotH) * V_Neubelt(NdotV, NdotL) * lightSheen;
  // Thin sheet: the key lighting the back side, shadowed from there.
  vec3 directTransmission = vec3(0.0);
  if (pipelineMax3(s.transmission) > 0.0) {
    #ifdef PIPELINE_THIN_SHEET
    // Lit through the sheet only when the key is geometrically behind it; with two-sided shadows the (denoised)
    // shadow above is already the back side's.
    float backNdotL = max(-dot(nl, L), 0.0) * step(0.0, -dot(N, L));
    float backShadow = shadowTwoSided > 0.5 || s.shadow >= 0.0 ? shadow : getShadowFixed(P, -N, 3.0);
    #else
    float backNdotL = clamp(-dot(n, L), 0.0, 1.0);
    float backShadow = backNdotL > 0.0 ? (s.shadow >= 0.0 ? s.shadow : getShadowFixed(P, -N, 3.0)) : 0.0;
    #endif
    if (backNdotL > 0.0) directTransmission = lightColor * backNdotL * backShadow * s.transmission * diffuseColor * PIPELINE_INV_PI;
    #ifdef PIPELINE_THIN_SHEET
    // Forward scattering (Henyey-Greenstein, normalized to keep the transmitted energy): edges glow toward the light.
    float g = s.transmissionForward;
    float hg = (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * dot(V, -L), 1.5);
    directTransmission *= min(hg / (1.0 + 2.6 * g), 6.0);
    #endif
  }

  // Indirect: SH env irradiance with AO, screen-space GI, prefiltered env specular.
  #if defined(OPAQUE) || defined(ALPHA_TO_COVERAGE)
  vec4 gi = sampleGI(giU);
  #else
  vec4 gi = vec4(0.0, 0.0, 0.0, 1.0);
  #endif
  gi.a = pow(clamp(gi.a, 0.0, 1.0), aoPower);
  if (aoMultiBounce > 0.0) {
    // Bright surfaces fill their own crevices with interreflections (Jimenez et al. 2016).
    float rho = clamp(dot(diffuseColor * (1.0 + s.transmission), vec3(0.2126, 0.7152, 0.0722)), 0.0, 0.95);
    float ma = 2.0404 * rho - 0.3324, mb = -4.7951 * rho + 0.6417, mc = 2.7552 * rho + 0.6903, x = gi.a;
    gi.a = mix(x, max(x, ((x * ma + mb) * x + mc) * x), aoMultiBounce);
  }
  float sphereVis = occluderCount > 0 ? sphereOcclusion(P, n) : 1.0;
  float ao = max(mix(1.0, gi.a, aoIntensity) * s.occlusion * sphereVis, aoMin);
  vec3 aoTint = max(mix(vec3(1.0), mix(aoColor, vec3(1.0), gi.a), aoIntensity) * s.occlusion * sphereVis, vec3(aoMin));
  directDiffuse *= mix(1.0, ao, aoDirect) * mix(1.0, sphereVis, 0.5);
  vec3 irradiance = max(evalSH(envRotation * n), vec3(0.0)) * envIntensity;

  vec2 dfg = EnvBRDFApprox(rough, NdotV);
  vec3 FssEss = f0 * dfg.x + dfg.y;
  float Ems = 1.0 - (dfg.x + dfg.y);
  vec3 Favg = f0 + (1.0 - f0) * 0.047619;
  vec3 multiScatter = FssEss * Favg / (1.0 - Ems * Favg) * Ems;
  vec3 kD = diffuseColor * (1.0 - pipelineMax3(FssEss + multiScatter));
  #ifdef PIPELINE_THIN_SHEET
  // What the surface reflects specularly doesn't enter the sheet.
  float enterE = 1.0 - pipelineMax3(FssEss + multiScatter);
  directDiffuse *= enterE;
  directTransmission *= enterE;
  #endif

  #ifdef PIPELINE_ANISOTROPY
  // Bent reflection normal for the environment (Filament's approximation).
  vec3 aDir = s.anisotropy >= 0.0 ? aB : aT;
  vec3 aTangent = cross(aDir, V);
  vec3 aNormal = cross(aTangent, aDir);
  float bend = abs(s.anisotropy) * clamp(5.0 * rough, 0.0, 1.0);
  vec3 R = reflect(-V, normalize(mix(n, aNormal, bend)));
  #else
  vec3 R = reflect(-V, n);
  #endif
  R = normalize(mix(R, n, alpha * alpha));
  vec3 radiance = textureLod(envMap, envRotation * R, envMapMaxLod * rough * (2.0 - rough)).rgb * envIntensity;
  #ifdef PIPELINE_SSR
  vec4 ssr = pipelineSSR(P, R, rough);
  radiance = mix(radiance, ssr.rgb, ssr.a);
  #endif
  #ifdef PIPELINE_REFLECTIONS
  // The material's own tracer (fragmentPars) replaces the environment where its reflection ray hits something.
  vec4 traced = traceReflection(P, R, rough);
  radiance = mix(radiance, traced.rgb, clamp(traced.a, 0.0, 1.0));
  #endif
  float so = specularOcclusion(NdotV, ao, alpha);

  vec3 indirectDiffuse = kD * (irradiance * aoTint + gi.rgb * giIntensity);
  vec3 indirectSpecular = (radiance * FssEss + multiScatter * irradiance) * so;
  vec3 indirectSheen = vec3(0.0);
  if (hasSheen) indirectSheen = s.sheenColor * IBLSheenBRDF(NdotV, sheenRough) * irradiance * ao;
  float specShadow = mix(1.0, shadow, specularShadow);
  indirectSpecular *= specShadow;
  indirectSheen *= specShadow;

  #ifdef PIPELINE_THIN_SHEET
  // Environment light from the far side through the sheet; screen-space AO is this side's, so the surface says
  // how open the far side is.
  directTransmission += s.transmission * diffuseColor * max(evalSH(envRotation * -n), vec3(0.0)) * envIntensity * s.transmissionOcclusion;
  #endif
  #ifdef PIPELINE_CLEARCOAT
  // Opt-in clearcoat (Filament's model): a dielectric GGX layer (F0 0.04) over everything below, which loses what the
  // coat reflects.
  vec3 coatLight = vec3(0.0);
  float cc = clamp(s.clearcoat, 0.0, 1.0);
  if (cc > 0.0) {
    vec3 Nc = normalize(s.clearcoatNormal);
    float ccRough = clamp(s.clearcoatRoughness, 0.045, 1.0);
    float ccAlpha = ccRough * ccRough;
    float NcV = clamp(dot(Nc, V), 1e-4, 1.0);
    float NcL = clamp(dot(Nc, L), 0.0, 1.0) * smoothstep(-0.2, 0.0, dot(N, L));
    float NcH = clamp(dot(Nc, H), 0.0, 1.0);
    float Fc = F_Schlick(VdotH, vec3(0.04)).x * cc;
    vec2 dfgC = EnvBRDFApprox(ccRough, NcV);
    float FcEnv = (0.04 * dfgC.x + dfgC.y) * cc;
    vec3 Rc = reflect(-V, Nc);
    Rc = normalize(mix(Rc, Nc, ccAlpha * ccAlpha));
    vec3 coatEnv = textureLod(envMap, envRotation * Rc, envMapMaxLod * ccRough * (2.0 - ccRough)).rgb * envIntensity;
    coatLight = lightColor * NcL * shadow * D_GGX(NcH, ccAlpha) * V_SmithGGXCorrelated(ccAlpha, NcV, NcL) * Fc * lightSpecular
      + coatEnv * FcEnv * specularOcclusion(NcV, ao, ccAlpha) * mix(1.0, shadow, specularShadow);
    directDiffuse *= 1.0 - Fc;
    directSpecular *= 1.0 - Fc;
    directTransmission *= 1.0 - Fc;
    directSheen *= 1.0 - Fc;
    indirectDiffuse *= 1.0 - FcEnv;
    indirectSpecular *= 1.0 - FcEnv;
    indirectSheen *= 1.0 - FcEnv;
  }
  #endif
  vec3 color = (directDiffuse + directSpecular + indirectDiffuse + indirectSpecular + directTransmission) * sheenScale
    + directSheen + indirectSheen + s.emissive;
  #ifdef PIPELINE_CLEARCOAT
  color += coatLight;
  #endif

  if (pipelineDebug > 0.5) {
    int d = int(pipelineDebug + 0.5);
    color = d == 1 ? vec3(shadow) : d == 2 ? vec3(ao) : d == 3 ? gi.rgb : s.albedo;
    #ifdef PIPELINE_SSR
    if (d == 5) color = ssr.rgb * ssr.a;
    #else
    if (d == 5) color = vec3(0.0);
    #endif
  }

  #ifdef OPAQUE
  outColor = vec4(color, 1.0);
  #elif defined(ALPHA_TO_COVERAGE)
  outColor = vec4(color, clamp(s.alpha, 0.0, 1.0));
  #else
  float a = clamp(s.alpha, 0.0, 1.0);
  outColor = vec4(color * a, a);
  #endif
#endif
}
`;
}

// Forward PBR material with PREPASS/SHADOW variants sharing one uniforms object.
class PipelineMaterial extends ShaderMaterial {
  constructor(params = {}) {
    const {
      color = 0xf4efe6,
      roughness = 0.8,
      metalness = 0,
      sheen = 0,
      sheenColor = 0xffffff,
      sheenRoughness = 0.5,
      emissive = 0x000000,
      transmission = 0,
      transmissionColor = 0xffffff,
      opacity = 1,
      transparent = false,
      side = FrontSide,
      flatShading = false,
      uniforms = {},
      vertexPars = "",
      vertex = "",
      vertexMain = "",
      varyings = {},
      fragmentPars = "",
      fragmentPrelude = "",
      surface = "",
      defines = {},
      instanceMotion = false,
      thinSheet = false,
      anisotropy = false,
      stochasticShadows = false,
      reflections = false,
      ssr = false,
      fragmentHit = false,
      clearcoat,
      clearcoatRoughness = 0.05,
      ...rest
    } = params;

    const own = {
      baseColor: { value: new Color(color) },
      roughness: { value: roughness },
      metalness: { value: metalness },
      sheen: { value: sheen },
      sheenColor: { value: new Color(sheenColor) },
      sheenRoughness: { value: sheenRoughness },
      emissive: { value: new Color(emissive) },
      opacity: { value: opacity },
      transmission: { value: new Color(transmissionColor).multiplyScalar(transmission) },
      clearcoat: { value: clearcoat ?? 0 },
      clearcoatRoughness: { value: clearcoatRoughness },
      prevModelMatrix: { value: new Matrix4() },
    };
    const source = { vertexPars, vertex, vertexMain, varyings, fragmentPars, fragmentPrelude, surface };
    const baseDefines = { ...defines };
    if (vertex.trim()) baseDefines.PIPELINE_DISPLACE = "";
    if (surface.trim()) baseDefines.PIPELINE_SURFACE = "";
    if (instanceMotion) baseDefines.PIPELINE_PREV_INSTANCING = "";
    if (thinSheet) baseDefines.PIPELINE_THIN_SHEET = "";
    if (anisotropy) baseDefines.PIPELINE_ANISOTROPY = "";
    if (stochasticShadows) baseDefines.PIPELINE_STOCHASTIC_SHADOW = "";
    if (reflections) baseDefines.PIPELINE_REFLECTIONS = "";
    if (ssr) baseDefines.PIPELINE_SSR = "";
    if (clearcoat !== undefined) baseDefines.PIPELINE_CLEARCOAT = "";
    if (fragmentHit) baseDefines.PIPELINE_FRAG_HIT = "";

    super({
      ...rest,
      glslVersion: GLSL3,
      uniforms: { ...globalUniforms, ...own, ...uniforms },
      defines: { ...baseDefines, PIPELINE_COLOR: "" },
      vertexShader: vertexShader(source),
      fragmentShader: fragmentShader(source),
      transparent,
      side,
    });

    this.flatShading = flatShading;
    this.isPipelineMaterial = true;
    this.type = "PipelineMaterial";
    this.toneMapped = false;
    this.premultipliedAlpha = true;
    this.lights = false;
    this.fog = false;
    this.instanceMotion = instanceMotion;
    this.ssr = ssr;
    this._source = source;
    this._baseDefines = baseDefines;
    this._variants = {};
  }

  // ShaderMaterial.copy deep-clones every uniform (and drops render-target textures): clone only our
  // own, share the globals by reference and keep render-target textures as the same texture.
  copy(source) {
    const all = source.uniforms;
    const own = {};
    for (const k in all) {
      if (all[k] !== globalUniforms[k] && !all[k].value?.isRenderTargetTexture) own[k] = all[k];
    }
    source.uniforms = own;
    try {
      super.copy(source);
    } finally {
      source.uniforms = all;
    }
    const cloned = this.uniforms;
    const uniforms = {};
    for (const k in all) {
      if (k in cloned) uniforms[k] = cloned[k];
      else uniforms[k] = all[k] === globalUniforms[k] ? globalUniforms[k] : { value: all[k].value };
    }
    this.uniforms = uniforms;
    this.flatShading = source.flatShading;
    this.isPipelineMaterial = true;
    this.type = "PipelineMaterial";
    this.toneMapped = false;
    this.premultipliedAlpha = source.premultipliedAlpha;
    this.lights = false;
    this.fog = false;
    this.instanceMotion = source.instanceMotion;
    this.ssr = source.ssr;
    this._source = source._source;
    this._baseDefines = { ...source._baseDefines };
    this._variants = {};
    return this;
  }

  get color() { return this.uniforms.baseColor.value; }
  set color(v) { this.uniforms.baseColor.value.set(v); }
  get roughness() { return this.uniforms.roughness.value; }
  set roughness(v) { this.uniforms.roughness.value = v; }
  get metalness() { return this.uniforms.metalness.value; }
  set metalness(v) { this.uniforms.metalness.value = v; }
  get sheen() { return this.uniforms.sheen.value; }
  set sheen(v) { this.uniforms.sheen.value = v; }
  get sheenColor() { return this.uniforms.sheenColor.value; }
  set sheenColor(v) { this.uniforms.sheenColor.value.set(v); }
  get sheenRoughness() { return this.uniforms.sheenRoughness.value; }
  set sheenRoughness(v) { this.uniforms.sheenRoughness.value = v; }
  get clearcoat() { return this.uniforms.clearcoat.value; }
  set clearcoat(v) { this.uniforms.clearcoat.value = v; }
  get clearcoatRoughness() { return this.uniforms.clearcoatRoughness.value; }
  set clearcoatRoughness(v) { this.uniforms.clearcoatRoughness.value = v; }
  get emissive() { return this.uniforms.emissive.value; }
  set emissive(v) { this.uniforms.emissive.value.set(v); }
  // Material's constructor assigns opacity before the uniforms exist.
  get opacity() { return this.uniforms?.opacity?.value ?? this._opacity ?? 1; }
  set opacity(v) {
    if (this.uniforms?.opacity) this.uniforms.opacity.value = v;
    else this._opacity = v;
  }

  customProgramCacheKey() {
    return "pipeline-color";
  }

  get variants() {
    return { prepass: this.getVariant("prepass"), shadow: this.getVariant("shadow") };
  }

  getVariant(name) {
    if (name === "color") return this;
    let m = this._variants[name];
    if (!m) {
      m = new ShaderMaterial({
        glslVersion: GLSL3,
        uniforms: this.uniforms,
        vertexShader: this.vertexShader,
        fragmentShader: this.fragmentShader,
      });
      m.isPipelineVariant = true;
      m.toneMapped = false;
      m.lights = false;
      m.fog = false;
      m.customProgramCacheKey = () => `pipeline-${name}`;
      if (name === "prepass") {
        m.onBeforeRender = (renderer, scene, camera, geometry, object) => {
          this.uniforms.prevModelMatrix.value.copy(object.userData[prevMatrixSource.key] ?? object.matrixWorld);
          m.uniformsNeedUpdate = true;
        };
      }
      m.userData.sourceVersion = -1;
      this._variants[name] = m;
    }
    this._syncVariant(m, name);
    return m;
  }

  _syncVariant(m, name) {
    m.side = name === "shadow" ? (this.shadowSide ?? this.side) : this.side;
    m.flatShading = this.flatShading;
    m.vertexColors = this.vertexColors;
    m.wireframe = this.wireframe;
    m.clippingPlanes = this.clippingPlanes;
    m.clipShadows = this.clipShadows;
    m.depthTest = true;
    m.depthWrite = true;
    m.transparent = false;
    m.colorWrite = true;
    if (m.userData.sourceVersion !== this.version) {
      const defines = { ...this.defines };
      delete defines.PIPELINE_COLOR;
      defines[VARIANT_DEFINES[name]] = "";
      m.defines = defines;
      m.vertexShader = this.vertexShader;
      m.fragmentShader = this.fragmentShader;
      m.needsUpdate = true;
      m.userData.sourceVersion = this.version;
    }
  }

  dispose() {
    for (const m of Object.values(this._variants)) m.dispose();
    super.dispose();
  }
}

export { PipelineMaterial, prevMatrixSource };
