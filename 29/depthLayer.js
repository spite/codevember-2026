import { Vector2 } from "three";

// Shared by post.js and the materials of a world's lateScene: the opaque pass's depth, so volumes can stop at it.
export const depthLayerUniforms = {
  uSceneDepth: { value: null },
  uDepthInvRes: { value: new Vector2(1, 1) },
  uCamNear: { value: 0.4 },
  uCamFar: { value: 950 },
};

// Distance along the view ray to the opaque scene at this fragment (very large where nothing was drawn).
export const sceneDistanceGLSL = /* glsl */ `
#include <packing>
uniform sampler2D uSceneDepth;
uniform vec2 uDepthInvRes;
uniform float uCamNear;
uniform float uCamFar;
float sceneDistance(vec3 rdWorld) {
  float d = texture2D(uSceneDepth, gl_FragCoord.xy * uDepthInvRes).x;
  if (d >= 0.99999) return 1e9;
  float viewZ = -perspectiveDepthToViewZ(d, uCamNear, uCamFar);
  vec3 camFwd = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  return viewZ / max(dot(rdWorld, camFwd), 1e-4);
}
`;
