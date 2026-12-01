// Temporal upscaling (opt-in, Pipeline `upscale`): each output pixel gathers the jittered render-resolution samples
// that landed near it this frame (Gaussian in output pixels, after Karis 2014), and blends them into the history by how
// close they landed, so a pixel that a sample hit squarely takes more of it. The history is reprojected along the
// nearest surface's velocity, read through a Catmull-Rom filter, clipped to this frame's neighbourhood (YCoCg) and
// dropped where last frame's depth shows something nearer covered the pixel (a disocclusion). Its alpha holds how many
// frames it has accumulated.
export const taauFragment = /* glsl */ `
precision highp float;
uniform sampler2D tCurrent;
uniform sampler2D tHistory;
uniform sampler2D tNormalVelocity;
uniform sampler2D tDepth;
uniform sampler2D tPrevDepth;
uniform vec2 renderRes;
uniform vec2 outRes;
uniform vec2 jitter;
uniform float hasHistory;
uniform float hasPrevDepth;
uniform float maxAccumulation;
uniform float historyCap;
uniform float clampGamma;
uniform float depthTolerance;
uniform float cameraNear;
uniform float cameraFar;
uniform float isOrtho;
in vec2 vUv;
layout(location = 0) out vec4 outColor;

vec3 toYCoCg(vec3 c) { return vec3(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * c.r - 0.5 * c.b, -0.25 * c.r + 0.5 * c.g - 0.25 * c.b); }
vec3 fromYCoCg(vec3 c) { return vec3(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z); }
vec3 compress(vec3 c) { return c / (1.0 + max(c.r, max(c.g, c.b))); }
vec3 expand(vec3 c) { return c / max(1.0 - max(c.r, max(c.g, c.b)), 1e-4); }

float linearDepth(float d) {
  return isOrtho > 0.5 ? cameraNear + d * (cameraFar - cameraNear) : cameraNear * cameraFar / (cameraFar - d * (cameraFar - cameraNear));
}

// History through a Catmull-Rom filter (five bilinear taps), so resampling it every frame doesn't blur.
vec3 sampleHistory(vec2 uv) {
  vec2 pos = uv * outRes;
  vec2 c = floor(pos - 0.5) + 0.5;
  vec2 f = pos - c;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 t0 = (c - 1.0) / outRes, t3 = (c + 2.0) / outRes, t12 = (c + w2 / w12) / outRes;
  vec3 r = textureLod(tHistory, vec2(t12.x, t0.y), 0.0).rgb * w12.x * w0.y
    + textureLod(tHistory, vec2(t0.x, t12.y), 0.0).rgb * w0.x * w12.y
    + textureLod(tHistory, t12, 0.0).rgb * w12.x * w12.y
    + textureLod(tHistory, vec2(t3.x, t12.y), 0.0).rgb * w3.x * w12.y
    + textureLod(tHistory, vec2(t12.x, t3.y), 0.0).rgb * w12.x * w3.y;
  float w = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
  return max(r / w, vec3(0.0));
}

void main() {
  vec2 uv = gl_FragCoord.xy / outRes;
  // Render pixel i saw the scene at uv (i + 0.5) / renderRes - jitter / 2.
  vec2 pr = (uv + 0.5 * jitter) * renderRes - 0.5;
  ivec2 base = ivec2(floor(pr + 0.5));
  ivec2 last = ivec2(renderRes) - 1;
  float scale2 = (renderRes.x / outRes.x) * (renderRes.x / outRes.x);

  vec3 sum = vec3(0.0), m1 = vec3(0.0), m2 = vec3(0.0);
  float wsum = 0.0, wmax = 0.0, nearest = 1.0;
  ivec2 nearestP = base;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 q = clamp(base + ivec2(x, y), ivec2(0), last);
    vec3 c = compress(texelFetch(tCurrent, q, 0).rgb);
    vec2 d = vec2(q) - pr;
    float w = exp(-2.29 * dot(d, d) / scale2);
    sum += c * w;
    wsum += w;
    wmax = max(wmax, w);
    vec3 yc = toYCoCg(c);
    m1 += yc;
    m2 += yc * yc;
    float z = texelFetch(tDepth, q, 0).r;
    if (z < nearest) {
      nearest = z;
      nearestP = q;
    }
  }
  vec3 cur = toYCoCg(sum / max(wsum, 1e-20));
  m1 /= 9.0;
  vec3 sigma = sqrt(max(m2 / 9.0 - m1 * m1, 0.0));

  vec2 velocity = texelFetch(tNormalVelocity, nearestP, 0).zw;
  vec2 prevUv = uv - 0.5 * velocity;
  float len = 0.0;
  vec3 hist = cur;
  if (hasHistory > 0.5 && all(greaterThanEqual(prevUv, vec2(0.0))) && all(lessThanEqual(prevUv, vec2(1.0)))) {
    len = textureLod(tHistory, prevUv, 0.0).a;
    hist = toYCoCg(compress(sampleHistory(prevUv)));
    if (any(isnan(hist)) || any(isinf(hist))) {
      hist = cur;
      len = 0.0;
    }
    // Something nearer covered this surface last frame: what the history holds there is that, not this.
    float zPrev = linearDepth(texelFetch(tPrevDepth, clamp(ivec2(prevUv * renderRes), ivec2(0), last), 0).r);
    float zCur = linearDepth(nearest);
    if (hasPrevDepth > 0.5 && zPrev < zCur * (1.0 - depthTolerance)) len = 0.0;
    vec3 lo = m1 - clampGamma * sigma, hi = m1 + clampGamma * sigma;
    vec3 center = 0.5 * (lo + hi), extent = max(0.5 * (hi - lo), vec3(1e-5));
    vec3 off = hist - center;
    vec3 ts = abs(off / extent);
    float t = max(ts.x, max(ts.y, ts.z));
    if (t > 1.0) {
      hist = center + off / t;
      len = min(len, 4.0);
    }
    // Resampling a moving history blurs it, so keep less of it the faster it moves.
    float speed = length(velocity * outRes * 0.5);
    len = min(len, mix(maxAccumulation, 6.0, clamp(speed / 8.0, 0.0, 1.0)));
    len = min(len, historyCap);
  }
  float alpha = len + wmax > 1e-20 ? wmax / (len + wmax) : 1.0;
  vec3 result = mix(hist, cur, alpha);
  outColor = vec4(expand(fromYCoCg(result)), min(len + wmax, maxAccumulation));
}
`;
