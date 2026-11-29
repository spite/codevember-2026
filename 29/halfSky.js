import { Scene, Mesh, ShaderMaterial, WebGLRenderTarget, HalfFloatType, LinearFilter, Matrix4, Vector2, Vector3, PlaneGeometry, OrthographicCamera } from "three";

// Renders a raymarched sky dome into a reduced-resolution target; the dome in the world scene samples it by view direction.
// With temporal: true the sky shader must write the distance to its clouds in alpha (>= 1e4 for "infinitely far"); each
// frame is then blended into a history reprojected onto where those clouds were, so the raymarch's per-frame jitter
// averages out into a smooth result.
// post: { uniforms, glsl } where glsl defines vec3 skyPost(vec3 col, vec3 dir, float dist), applied at full resolution
// after accumulation (for effects that move differently from the clouds, so they never smear in the history)
export function createHalfResSky(sky, scale = 0.5, { temporal = false, post = null } = {}) {
  const fullMat = sky.material;
  const full = new Mesh(sky.geometry, fullMat);
  full.renderOrder = sky.renderOrder;
  full.frustumCulled = false;
  const scene = new Scene();
  scene.add(full);

  const opts = { type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter, depthBuffer: false };
  const target = new WebGLRenderTarget(1, 1, opts);
  const history = temporal ? [new WebGLRenderTarget(1, 1, opts), new WebGLRenderTarget(1, 1, opts)] : null;
  let histIdx = 0;
  let valid = false;
  let frame = 0;
  let lastTravel = 0;
  let lastDrift = 0;
  const viewProj = new Matrix4();
  const prevViewProj = new Matrix4();
  const invViewProj = new Matrix4();

  const resolveMat = temporal
    ? new ShaderMaterial({
        uniforms: {
          uCur: { value: null },
          uHist: { value: null },
          uTexel: { value: new Vector2() },
          uInvViewProj: { value: invViewProj },
          uPrevViewProj: { value: prevViewProj },
          uCamPos: { value: new Vector3() },
          uTravelDelta: { value: new Vector3() },
          uValid: { value: 0 },
        },
        vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
        fragmentShader: /* glsl */ `
          uniform sampler2D uCur;
          uniform sampler2D uHist;
          uniform vec2 uTexel;
          uniform mat4 uInvViewProj;
          uniform mat4 uPrevViewProj;
          uniform vec3 uCamPos;
          uniform vec3 uTravelDelta;
          uniform float uValid;
          varying vec2 vUv;
          void main() {
            vec4 cur = texture2D(uCur, vUv);
            if (uValid < 0.5) { gl_FragColor = cur; return; }
            vec3 mn = cur.rgb, mx = cur.rgb;
            for (int j = -1; j <= 1; j++) {
              for (int i = -1; i <= 1; i++) {
                vec3 c = texture2D(uCur, vUv + vec2(float(i), float(j)) * uTexel).rgb;
                mn = min(mn, c);
                mx = max(mx, c);
              }
            }
            vec4 wp = uInvViewProj * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
            vec3 dir = normalize(wp.xyz / wp.w - uCamPos);
            // Clouds move with the flight and the wind, so the same cloud was uTravelDelta away last frame
            vec4 pc = cur.a < 9000.0
              ? uPrevViewProj * vec4(uCamPos + dir * cur.a - uTravelDelta, 1.0)
              : uPrevViewProj * vec4(dir, 0.0);
            vec2 puv = pc.xy / pc.w * 0.5 + 0.5;
            if (pc.w <= 0.0 || any(lessThan(puv, vec2(0.0))) || any(greaterThan(puv, vec2(1.0)))) { gl_FragColor = cur; return; }
            vec3 hist = clamp(texture2D(uHist, puv).rgb, mn, mx);
            gl_FragColor = vec4(mix(hist, cur.rgb, 0.25), cur.a);
          }
        `,
        depthTest: false,
        depthWrite: false,
      })
    : null;
  const resolveScene = new Scene();
  const orthoCam = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  if (temporal) {
    const quad = new Mesh(new PlaneGeometry(2, 2), resolveMat);
    quad.frustumCulled = false;
    resolveScene.add(quad);
  }

  sky.material = new ShaderMaterial({
    side: fullMat.side,
    depthWrite: fullMat.depthWrite,
    depthTest: fullMat.depthTest,
    uniforms: {
      uSky: { value: target.texture },
      uTexel: { value: new Vector2(1, 1) },
      ...(post ? post.uniforms : {}),
      uViewProj: { value: viewProj },
      uBlur: { value: temporal ? 0.0 : 1.0 },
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
      uniform sampler2D uSky;
      uniform vec2 uTexel;
      uniform mat4 uViewProj;
      uniform float uBlur;
      ${post ? post.glsl : ""}
      varying vec3 vDir;
      void main() {
        vec4 c = uViewProj * vec4(normalize(vDir), 0.0);
        vec2 uv = c.w > 1e-4 ? c.xy / c.w * 0.5 + 0.5 : vec2(0.5);
        uv = clamp(uv, 0.0, 1.0);
        vec4 skyS = texture2D(uSky, uv);
        vec3 col = skyS.rgb;
        if (uBlur > 0.5) {
          // 3x3 tent over the half-res image smooths the raymarch's dither noise
          vec3 sum = col * 4.0;
          sum += (texture2D(uSky, uv + vec2(uTexel.x, 0.0)).rgb + texture2D(uSky, uv - vec2(uTexel.x, 0.0)).rgb
              + texture2D(uSky, uv + vec2(0.0, uTexel.y)).rgb + texture2D(uSky, uv - vec2(0.0, uTexel.y)).rgb) * 2.0;
          sum += texture2D(uSky, uv + uTexel).rgb + texture2D(uSky, uv - uTexel).rgb
             + texture2D(uSky, uv + vec2(uTexel.x, -uTexel.y)).rgb + texture2D(uSky, uv + vec2(-uTexel.x, uTexel.y)).rgb;
          col = sum / 16.0;
        }
        ${post ? "col = skyPost(col, normalize(vDir), skyS.a);" : ""}
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  return {
    scene,
    render(renderer, camera, width, height, scissor = null, travelZ = 0, driftX = 0) {
      const w = Math.max(1, Math.round(width * scale));
      const h = Math.max(1, Math.round(height * scale));
      if (target.width !== w || target.height !== h) {
        target.setSize(w, h);
        if (temporal) {
          history[0].setSize(w, h);
          history[1].setSize(w, h);
        }
        sky.material.uniforms.uTexel.value.set(1 / w, 1 / h);
        valid = false;
      }
      if (scissor) {
        const sx = w / width;
        const sy = h / height;
        const x0 = Math.max(0, Math.floor(scissor.x * sx) - 1);
        const y0 = Math.max(0, Math.floor(scissor.y * sy) - 1);
        target.scissor.set(x0, y0, Math.ceil(scissor.w * sx) + 3, Math.ceil(scissor.h * sy) + 3);
        target.scissorTest = true;
      } else {
        target.scissorTest = false;
      }
      if (fullMat.uniforms.uFrame) fullMat.uniforms.uFrame.value = temporal ? frame++ % 64 : 0;
      full.position.copy(sky.position);
      const prev = renderer.getRenderTarget();
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);

      if (temporal) {
        const delta = travelZ - lastTravel;
        lastTravel = travelZ;
        const driftDelta = driftX - lastDrift;
        lastDrift = driftX;
        // The portal preview renders a scissored corner at another size: no reliable history there
        if (Math.abs(delta) > 40 || scissor) valid = false;
        const out = history[histIdx];
        const hist = history[1 - histIdx];
        invViewProj.copy(viewProj).invert();
        resolveMat.uniforms.uCur.value = target.texture;
        resolveMat.uniforms.uHist.value = hist.texture;
        resolveMat.uniforms.uTexel.value.set(1 / w, 1 / h);
        resolveMat.uniforms.uCamPos.value.copy(camera.position);
        resolveMat.uniforms.uTravelDelta.value.set(driftDelta, 0, delta);
        resolveMat.uniforms.uValid.value = valid ? 1 : 0;
        renderer.setRenderTarget(out);
        renderer.render(resolveScene, orthoCam);
        sky.material.uniforms.uSky.value = out.texture;
        prevViewProj.copy(viewProj);
        histIdx = 1 - histIdx;
        valid = !scissor;
      }
      renderer.setRenderTarget(prev);
    },
  };
}
