// Screen-space reflections for PipelineMaterial ({ ssr: true }), traced in the main pass against the half-res
// geometry (giGeoMap) and shaded from last frame's colour. The crossing is found by a few stratified probes, then
// refined by Newton's method on the depth buffer's facets with a regula-falsi fallback (after Mayer, Assarsson and
// Sintorn, "Ultrafast Screen-Space Refractions and Caustics via Newton's Method", JCGT 2026).
export const ssrChunk = /* glsl */ `
#ifndef SSR_CHUNK
#define SSR_CHUNK
#define SSR_PROBES 24
#define SSR_ITERATIONS 5
#define SSR_BIG 1e20
#ifndef PIPELINE_PROJECTION_MATRIX
#define PIPELINE_PROJECTION_MATRIX
uniform mat4 projectionMatrix;
#endif
uniform sampler2D ssrColor;
uniform float ssrColorValid;
uniform float ssrColorMaxLod;
uniform float ssrEnabled;
uniform float ssrMaxDistance;
uniform float ssrThickness;
uniform float ssrRoughnessCutoff;
uniform float ssrEdgeFade;

// View-space depth (-z) of a giGeoMap texel; 0 is the background.
float ssrTexelDepth(float g) {
  return g <= 0.0 ? 0.0 : isOrthographic ? g + cameraNear - 1e-3 : g;
}

vec3 ssrViewFromUv(vec2 uv, float d) {
  vec2 ndc = uv * 2.0 - 1.0;
  float p00 = projectionMatrix[0][0], p11 = projectionMatrix[1][1];
  if (isOrthographic) return vec3((ndc.x - projectionMatrix[3][0]) / p00, (ndc.y - projectionMatrix[3][1]) / p11, -d);
  return vec3((ndc.x + projectionMatrix[2][0]) * d / p00, (ndc.y + projectionMatrix[2][1]) * d / p11, -d);
}

vec2 ssrUvFromView(vec3 p) {
  vec4 c = projectionMatrix * vec4(p, 1.0);
  return c.xy / c.w * 0.5 + 0.5;
}

// A depth-buffer facet: the plane through a texel's centre point with its normal, turned to face the camera.
struct SSRFacet {
  vec3 n;
  vec3 p;
  float d;
  ivec2 tx;
};

SSRFacet ssrFacet(ivec2 tx) {
  vec4 g = texelFetch(giGeoMap, tx, 0);
  SSRFacet f;
  f.tx = tx;
  f.d = ssrTexelDepth(g.x);
  vec2 uv = (vec2(tx * 2) + 0.5) / resolution;
  f.p = ssrViewFromUv(uv, f.d);
  f.n = normalize(mat3(viewMatrix) * giUnpackNormal(g.y));
  bool away = isOrthographic ? f.n.z < 0.0 : dot(f.n, f.p) > 0.0;
  f.n = away ? -f.n : f.n;
  return f;
}

ivec2 ssrTexel(vec2 uv) {
  ivec2 hs = textureSize(giGeoMap, 0);
  return clamp(ivec2(floor(uv * resolution * 0.5)), ivec2(0), hs - 1);
}

// Depth where the view ray through uv meets the facet's plane.
float ssrFacetDepth(vec2 uv, SSRFacet f) {
  if (isOrthographic) {
    vec3 o = ssrViewFromUv(uv, 0.0);
    float dn = -f.n.z;
    return abs(dn) > 1e-4 ? dot(f.n, f.p - o) / dn : f.d;
  }
  float dn = dot(f.n, ssrViewFromUv(uv, 1.0));
  return abs(dn) > 1e-4 ? dot(f.n, f.p) / dn : f.d;
}

// Tangent of the half-angle of a roughness's specular cone (Phong-equivalent lobe).
float ssrConeTangent(float rough) {
  float a = rough * rough;
  float n = 2.0 / max(a * a, 1e-8) - 2.0;
  float c = pow(0.244, 1.0 / (n + 1.0));
  return sqrt(max(1.0 - c * c, 0.0)) / c;
}

// rgb: last frame's colour where the world-space ray P + R s meets the depth buffer, a: confidence.
vec4 pipelineSSR(vec3 P, vec3 R, float rough) {
  if (ssrEnabled < 0.5 || ssrColorValid < 0.5 || rough >= ssrRoughnessCutoff) return vec4(0.0);
  vec3 O = (viewMatrix * vec4(P, 1.0)).xyz;
  vec3 D = normalize(mat3(viewMatrix) * R);
  float d0 = -O.z;
  vec2 fullPx = resolution;
  vec2 halfPx = vec2(textureSize(giGeoMap, 0));

  // The segment, clipped to the near plane, the far plane and the screen; t is screen-linear, s the ray length.
  float sEnd = ssrMaxDistance;
  if (D.z > 1e-6) sEnd = min(sEnd, (-cameraNear * 1.001 - O.z) / D.z);
  if (D.z < -1e-6) sEnd = min(sEnd, (-cameraFar - O.z) / D.z);
  vec3 E = O + D * sEnd;
  vec2 uvO = ssrUvFromView(O);
  vec2 dUv = ssrUvFromView(E) - uvO;
  vec4 cO = projectionMatrix * vec4(O, 1.0);
  vec4 cE = projectionMatrix * vec4(E, 1.0);
  float k0 = 1.0 / cO.w, kE = 1.0 / cE.w;
  vec2 lo = 0.5 / halfPx, hi = 1.0 - lo;
  float tIn = 0.0, tOut = 1.0;
  for (int a = 0; a < 2; a++) {
    float dd = dUv[a];
    if (abs(dd) <= 1e-9) {
      if (uvO[a] < lo[a] || uvO[a] > hi[a]) tOut = -1.0;
      continue;
    }
    float t0 = (lo[a] - uvO[a]) / dd, t1 = (hi[a] - uvO[a]) / dd;
    tIn = max(tIn, min(t0, t1));
    tOut = min(tOut, max(t0, t1));
  }
  float lenPx = max(length(dUv * halfPx), 1e-6);
  // Start a texel and a half out, so the ray leaves its own facet.
  float tLo = max(tIn, 1.5 / lenPx);
  float tHi = tOut;
  if (tHi <= tLo) return vec4(0.0);

  #define SSR_S(t) (sEnd * (t) * kE / mix(k0, kE, (t)))
  #define SSR_T(s) ((s) * k0 / max(sEnd * kE - (s) * (kE - k0), 1e-30))
  #define SSR_UV(s) ssrUvFromView(O + D * (s))

  // Probes, denser near the origin, until the ray first passes behind a surface by no more than the thickness; failing
  // that, the first time it passes behind one at all (a probe deep inside a thick object).
  float eps = 2e-4;
  float count = clamp(ceil(2.0 * sqrt((tHi - tLo) * lenPx)), 2.0, float(SSR_PROBES));
  float xi = fract(52.9829189 * fract(dot(gl_FragCoord.xy + 5.588238 * mod(frame, 64.0), vec2(0.06711056, 0.00583715))));
  float sa = SSR_S(tLo), ga = -eps * d0, sb = 0.0, gb = 0.0;
  vec4 first = vec4(0.0);
  float prevRayD = d0;
  bool found = false, haveFirst = false, inFront = true;
  for (int i = 0; i < SSR_PROBES; i++) {
    if (float(i) >= count) break;
    float v = (float(i) + xi) / count;
    float t = tLo + (tHi - tLo) * v * v;
    float s = SSR_S(t);
    float rayD = -(O.z + D.z * s);
    float sceneD = ssrTexelDepth(texelFetch(giGeoMap, ssrTexel(mix(uvO, uvO + dUv, t)), 0).x);
    float g = sceneD > 0.0 ? rayD - sceneD : -SSR_BIG;
    if (g <= eps * rayD) {
      sa = s;
      ga = g;
      inFront = true;
    } else if (inFront) {
      if (!haveFirst) first = vec4(sa, ga, s, g);
      haveFirst = true;
      if (g <= ssrThickness * rayD + 2.0 * abs(rayD - prevRayD)) {
        sb = s;
        gb = g;
        found = true;
        break;
      }
      inFront = false;
    }
    prevRayD = rayD;
  }
  if (!found && !haveFirst) return vec4(0.0);
  if (!found) {
    sa = first.x;
    ga = first.y;
    sb = first.z;
    gb = first.w;
  }

  // Newton on the facet under the current point, regula falsi when its root leaves the bracket.
  float sC = sb;
  SSRFacet f = ssrFacet(ssrTexel(SSR_UV(sb)));
  float tA = SSR_T(sa), tB = SSR_T(sb), tC = tB;
  int side = 0;
  for (int i = 0; i < SSR_ITERATIONS; i++) {
    float den = dot(f.n, D);
    float sN = dot(f.n, f.p - O) / (abs(den) > 1e-20 ? den : 1e-20);
    bool usable = abs(den) > 0.02 && f.d > 0.0;
    float newtonPx = abs(SSR_T(sN) - tC) * lenPx;
    // The current point is already its facet's root: settle on it if it lies on that facet's texel.
    if (usable && newtonPx < 0.25) {
      if (ssrTexel(SSR_UV(sN)) == f.tx && sN > sa && sN < sb) sC = sN;
      break;
    }
    float w = clamp(ga / min(ga - gb, -1e-20), 0.1, 0.9);
    float sNext = usable && sN > sa && sN < sb ? sN : sa + (sb - sa) * w;
    vec2 uvN = SSR_UV(sNext);
    ivec2 txN = ssrTexel(uvN);
    if (txN != f.tx) f = ssrFacet(txN);
    float rayD = -(O.z + D.z * sNext);
    float g = f.d > 0.0 ? rayD - ssrFacetDepth(uvN, f) : -SSR_BIG;
    float tN = SSR_T(sNext);
    float stepPx = abs(tN - tC) * lenPx;
    if (g > eps * rayD) {
      sb = sNext;
      gb = g;
      tB = tN;
      if (side == 1) ga *= 0.5;
      side = 1;
    } else {
      sa = sNext;
      ga = g;
      tA = tN;
      if (side == -1) gb *= 0.5;
      side = -1;
    }
    sC = sNext;
    tC = tN;
    if (stepPx < 0.25 || abs(tB - tA) * lenPx < 1.0) break;
  }

  // Accept a front-facing facet within the thickness of the ray, on screen and not the background.
  vec3 X = O + D * sC;
  vec2 uvX = ssrUvFromView(X);
  float rayD = -X.z;
  f = ssrFacet(ssrTexel(uvX));
  float gap = abs(rayD - ssrFacetDepth(uvX, f));
  bool hit = f.d > 0.0 && dot(f.n, D) < 0.0 && gap <= ssrThickness * rayD + 2.0 / halfPx.y * rayD
    && all(greaterThanEqual(uvX, vec2(0.0))) && all(lessThanEqual(uvX, vec2(1.0)));
  if (!hit) return vec4(0.0);

  // Last frame's colour at the hit, blurred by the cone the roughness spreads over the ray's length.
  vec4 prevClip = prevViewProjection * vec4(P + R * sC, 1.0);
  vec2 uvPrev = prevClip.xy / prevClip.w * 0.5 + 0.5;
  if (prevClip.w <= 0.0 || any(lessThan(uvPrev, vec2(0.0))) || any(greaterThan(uvPrev, vec2(1.0)))) return vec4(0.0);
  float pxAngle = 2.0 / (projectionMatrix[1][1] * fullPx.y);
  float footPx = 2.0 * sC * ssrConeTangent(max(rough, 0.02)) / (pxAngle * (isOrthographic ? 1.0 : max(rayD, 1e-6)));
  float lod = clamp(log2(max(footPx, 1.0)) - 1.0, 0.0, ssrColorMaxLod);
  vec3 color = textureLod(ssrColor, uvPrev, lod).rgb;

  vec2 edge = min(uvPrev, 1.0 - uvPrev);
  float conf = smoothstep(0.0, ssrEdgeFade, min(edge.x, edge.y));
  conf *= 1.0 - smoothstep(0.6 * ssrMaxDistance, ssrMaxDistance, sC);
  conf *= 1.0 - smoothstep(0.75 * ssrRoughnessCutoff, ssrRoughnessCutoff, rough);
  // Rays heading at the camera hit what the buffer can't see behind.
  conf *= 1.0 - smoothstep(0.6, 0.95, D.z);
  #undef SSR_S
  #undef SSR_T
  #undef SSR_UV
  return vec4(color, conf);
}
#endif
`;
