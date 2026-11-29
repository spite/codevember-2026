import {
  WebGLRenderTarget,
  HalfFloatType,
  LinearFilter,
  RGBAFormat,
  Scene,
  OrthographicCamera,
  Mesh,
  PlaneGeometry,
  ShaderMaterial,
  Vector2,
  Vector3,
  DepthTexture,
  UnsignedIntType,
  CustomBlending,
  OneFactor,
  OneMinusSrcAlphaFactor,
  Color,
} from "three";
import { depthLayerUniforms } from "./depthLayer.js";
import { tonemap } from "shaders/pipeline/final.js";

// three's ShaderMaterial prefix already declares the Rec.2020 matrices
const agxGLSL = tonemap.replace(/const mat3 LINEAR_[A-Z0-9_]+ = mat3\([^;]*\);/g, "");

function makeTarget(w, h, depth = false, depthTexture = false, samples = 0) {
  w = Math.max(1, w);
  h = Math.max(1, h);
  return new WebGLRenderTarget(w, h, {
    type: HalfFloatType,
    format: RGBAFormat,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: depth,
    stencilBuffer: false,
    depthTexture: depthTexture ? new DepthTexture(w, h, UnsignedIntType) : null,
    samples,
    resolveDepthBuffer: false,
  });
}

const FULLSCREEN_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export function createPostPipeline(renderer) {
  const quadGeo = new PlaneGeometry(2, 2);
  const orthoCam = new OrthographicCamera(-1, 1, 1, -1, 0, 1);

  let width = 1280;
  let height = 720;
  let dpr = 1;

  // Dual HDR world targets (current at 1.0x + next world at 0.65x for smooth zero-drop portal projection)
  const NEXT_SCALE = 0.65;
  const rtNext = makeTarget(Math.round(width * NEXT_SCALE), Math.round(height * NEXT_SCALE), true, true, 4);
  const rtMain = makeTarget(width, height, true, true, 4);
  // Late layers (volumes that stop at the opaque depth) render here, then blend back premultiplied
  const rtLate = makeTarget(width, height, false);
  const rtLateNext = makeTarget(Math.round(width * NEXT_SCALE), Math.round(height * NEXT_SCALE), false);
  const lateMat = new ShaderMaterial({
    uniforms: { uTex: { value: null } },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D uTex;
      varying vec2 vUv;
      void main() {
        gl_FragColor = texture2D(uTex, vUv);
      }
    `,
    depthTest: false,
    depthWrite: false,
    transparent: true,
    blending: CustomBlending,
    blendSrc: OneFactor,
    blendDst: OneMinusSrcAlphaFactor,
    blendSrcAlpha: OneFactor,
    blendDstAlpha: OneMinusSrcAlphaFactor,
  });
  const lateScene = new Scene();
  lateScene.add(new Mesh(quadGeo, lateMat));
  const clearColor = new Color();

  // 4-level HDR bloom chain
  const bloomLevels = 4;
  const bloomA = [];
  const bloomB = [];
  for (let i = 0; i < bloomLevels; i++) {
    const scale = 1 << (i + 1);
    bloomA.push(makeTarget(width / scale, height / scale, false));
    bloomB.push(makeTarget(width / scale, height / scale, false));
  }

  // Pass 1: Bright-pass threshold + downsample
  const thresholdMat = new ShaderMaterial({
    uniforms: {
      uTex: { value: null },
      uThreshold: { value: 1.18 },
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D uTex;
      uniform float uThreshold;
      varying vec2 vUv;
      void main() {
        vec3 col = texture2D(uTex, vUv).rgb;
        float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
        float soft = smoothstep(uThreshold, uThreshold + 0.95, luma);
        gl_FragColor = vec4(min(col * soft, vec3(4.0)), 1.0);
      }
    `,
  });
  const thresholdScene = new Scene();
  thresholdScene.add(new Mesh(quadGeo, thresholdMat));

  // Pass 2: Separable 5-tap hardware-bilinear Gaussian blur (mathematically identical to 9-tap Gaussian, 44% fewer texture fetches!)
  const blurMat = new ShaderMaterial({
    uniforms: {
      uTex: { value: null },
      uDir: { value: new Vector2(1, 0) },
      uTexel: { value: new Vector2(1 / 640, 1 / 360) },
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D uTex;
      uniform vec2 uDir;
      uniform vec2 uTexel;
      varying vec2 vUv;
      void main() {
        vec2 stepUv = uDir * uTexel * 1.45;
        vec3 sum = texture2D(uTex, vUv).rgb * 0.2270270270;
        sum += texture2D(uTex, vUv + stepUv * 1.3846153846).rgb * 0.3162162162;
        sum += texture2D(uTex, vUv - stepUv * 1.3846153846).rgb * 0.3162162162;
        sum += texture2D(uTex, vUv + stepUv * 3.2307692308).rgb * 0.0702702703;
        sum += texture2D(uTex, vUv - stepUv * 3.2307692308).rgb * 0.0702702703;
        gl_FragColor = vec4(sum, 1.0);
      }
    `,
  });
  const blurScene = new Scene();
  blurScene.add(new Mesh(quadGeo, blurMat));

  // Pass 3: Final composite (radial motion blur + chromatic aberration + multi-mip bloom + ACES + grain + vignette)
  const finalMat = new ShaderMaterial({
    uniforms: {
      uMain: { value: rtMain.texture },
      uBloom0: { value: bloomA[0].texture },
      uBloom1: { value: bloomA[1].texture },
      uBloom2: { value: bloomA[2].texture },
      uBloom3: { value: bloomA[3].texture },
      uCenter: { value: new Vector2(0.5, 0.5) },
      uRadialBlur: { value: 0.18 },
      uChroma: { value: 0.0025 },
      uBloomStrength: { value: 0.36 },
      uExposure: { value: 1.0 },
      uContrast: { value: 1.1 },
      uSaturation: { value: 1.0 },
      uLift: { value: new Vector3(0, 0, 0) },
      uGain: { value: new Vector3(1, 1, 1) },
      uFlash: { value: 0.0 },
      uTime: { value: 0.0 },
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMain;
      uniform sampler2D uBloom0;
      uniform sampler2D uBloom1;
      uniform sampler2D uBloom2;
      uniform sampler2D uBloom3;
      uniform vec2 uCenter;
      uniform float uRadialBlur;
      uniform float uChroma;
      uniform float uBloomStrength;
      uniform float uExposure;
      uniform float uContrast;
      uniform float uSaturation;
      uniform vec3 uLift;
      uniform vec3 uGain;
      uniform float uFlash;
      uniform float uTime;
      varying vec2 vUv;

      ${agxGLSL}

      float hash12(vec2 p) {
        vec3 p3 = fract(vec3(p.xyx) * 0.1031);
        p3 += dot(p3, p3.yzx + 33.33);
        return fract((p3.x + p3.y) * p3.z);
      }

      void main() {
        vec2 toCenter = vUv - uCenter;
        float dist = length(toCenter);

        // Portal-centered radial motion blur (early-out in sharp center + 7 IGN-jittered taps toward edges)
        vec3 col = vec3(0.0);
        float blurAmt = uRadialBlur * smoothstep(0.04, 0.75, dist) * 0.085;
        if (uChroma > 0.0001) {
          vec2 ca = toCenter * uChroma * smoothstep(0.2, 0.75, dist) * (1.0 + dist * 1.6);
          col.r = texture2D(uMain, clamp(vUv + ca, 0.001, 0.999)).r;
          col.g = texture2D(uMain, vUv).g;
          col.b = texture2D(uMain, clamp(vUv - ca, 0.001, 0.999)).b;
        } else {
          col = texture2D(uMain, vUv).rgb;
        }
        if (blurAmt > 0.0006) {
          // Evenly spaced taps (jittered ones read as grain)
          float totalW = 1.0;
          for (int i = 1; i < 9; i++) {
            float fi = float(i) / 8.5;
            float w = 1.0 - fi * 0.65;
            vec2 sampleUv = clamp(vUv - toCenter * fi * blurAmt, 0.001, 0.999);
            col += texture2D(uMain, sampleUv).rgb * w;
            totalW += w;
          }
          col /= totalW;
        }

        // Multi-scale HDR bloom
        vec3 bloom = texture2D(uBloom0, vUv).rgb * 0.40
                   + texture2D(uBloom1, vUv).rgb * 0.30
                   + texture2D(uBloom2, vUv).rgb * 0.20
                   + texture2D(uBloom3, vUv).rgb * 0.15;
        col += bloom * uBloomStrength;

        // Incandescent portal crossing flash
        col += vec3(1.6, 1.2, 0.65) * uFlash * (0.5 + 0.8 * exp(-dist * 2.5));

        col = linearToSRGB(agx(col * uExposure));

        // Per-world grade: signature colour lifted into the shadows, tinted gain on the highlights
        col = col * uGain + uLift * (1.0 - col);
        col = (col - 0.42) * uContrast + 0.42;
        float gLuma = dot(col, vec3(0.2126, 0.7152, 0.0722));
        col = mix(vec3(gLuma), col, uSaturation);

        // Subtle cinematic vignette & film grain
        vec2 vigUv = vUv * 2.0 - 1.0;
        float vig = 1.0 - dot(vigUv, vigUv) * 0.22;
        col *= clamp(vig, 0.55, 1.0);

        float grain = (hash12(gl_FragCoord.xy + fract(uTime * 13.7) * 100.0) - 0.5) * 0.012;
        col += grain;

        gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
      }
    `,
  });
  const finalScene = new Scene();
  finalScene.add(new Mesh(quadGeo, finalMat));

  function setSize(w, h, nextDpr) {
    width = Math.max(1, Math.floor(w));
    height = Math.max(1, Math.floor(h));
    dpr = nextDpr || 1;
    const pw = Math.max(1, Math.floor(width * dpr));
    const ph = Math.max(1, Math.floor(height * dpr));

    rtNext.setSize(Math.max(1, Math.round(pw * NEXT_SCALE)), Math.max(1, Math.round(ph * NEXT_SCALE)));
    rtMain.setSize(pw, ph);
    rtLate.setSize(pw, ph);
    rtLateNext.setSize(rtNext.width, rtNext.height);
    for (let i = 0; i < bloomLevels; i++) {
      const scale = 1 << (i + 1);
      const bw = Math.max(2, Math.floor(pw / scale));
      const bh = Math.max(2, Math.floor(ph / scale));
      bloomA[i].setSize(bw, bh);
      bloomB[i].setSize(bw, bh);
    }
  }

  // Renders a late scene against target's depth into lateTarget, then blends it over target
  function renderLate(scene, camera, target, lateTarget, scissor) {
    depthLayerUniforms.uSceneDepth.value = target.depthTexture;
    depthLayerUniforms.uDepthInvRes.value.set(1 / target.width, 1 / target.height);
    depthLayerUniforms.uCamNear.value = camera.near;
    depthLayerUniforms.uCamFar.value = camera.far;
    if (scissor) {
      lateTarget.scissor.set(scissor.x, scissor.y, scissor.w, scissor.h);
      lateTarget.scissorTest = true;
    } else {
      lateTarget.scissorTest = false;
    }
    const prevAutoClear = renderer.autoClear;
    renderer.getClearColor(clearColor);
    const prevAlpha = renderer.getClearAlpha();
    renderer.setRenderTarget(lateTarget);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, false, false);
    renderer.autoClear = false;
    renderer.render(scene, camera);
    lateTarget.scissorTest = false;
    renderer.setClearColor(clearColor, prevAlpha);
    renderer.setRenderTarget(target);
    lateMat.uniforms.uTex.value = lateTarget.texture;
    renderer.render(lateScene, orthoCam);
    renderer.autoClear = prevAutoClear;
  }

  function render({
    currentScene,
    nextScene,
    renderNext,
    nextScissor = null,
    camera,
    portalScreenPos,
    radialBlur,
    chroma,
    bloomStrength,
    flash,
    time,
    grade = null,
    currentLate = null,
    nextLate = null,
    currentOverlay = null,
    nextOverlay = null,
  }) {
    const prevTarget = renderer.getRenderTarget();

    // 1. Render next world into rtNext ONLY inside the portal's projected screen scissor box!
    if (renderNext && nextScene) {
      if (nextScissor) {
        rtNext.scissor.set(nextScissor.x, nextScissor.y, nextScissor.w, nextScissor.h);
        rtNext.scissorTest = true;
      } else {
        rtNext.scissorTest = false;
      }
      // Resolving multisampled depth is slow on ANGLE/D3D, so only frames with a late layer pay for it
      rtNext.resolveDepthBuffer = !!nextLate;
      renderer.setRenderTarget(rtNext);
      renderer.clear(true, true, false);
      renderer.render(nextScene, camera);
      if (nextLate) renderLate(nextLate, camera, rtNext, rtLateNext, nextScissor);
      if (nextOverlay) {
        const prevAutoClear = renderer.autoClear;
        renderer.autoClear = false;
        renderer.setRenderTarget(rtNext);
        renderer.render(nextOverlay, camera);
        renderer.autoClear = prevAutoClear;
      }
      rtNext.scissorTest = false;
    }

    // 2. Render current world (including depth-tested portal aperture sampling rtNext) into rtMain
    rtMain.resolveDepthBuffer = !!currentLate;
    renderer.setRenderTarget(rtMain);
    renderer.clear(true, true, false);
    renderer.render(currentScene, camera);
    if (currentLate) renderLate(currentLate, camera, rtMain, rtLate, null);
    // Additive effects that write no depth go on top of the late layer, still depth-tested against the scene
    if (currentOverlay) {
      const prevAutoClear = renderer.autoClear;
      renderer.autoClear = false;
      renderer.setRenderTarget(rtMain);
      renderer.render(currentOverlay, camera);
      renderer.autoClear = prevAutoClear;
    }

    // 3. Multi-level bloom
    thresholdMat.uniforms.uTex.value = rtMain.texture;
    renderer.setRenderTarget(bloomA[0]);
    renderer.render(thresholdScene, orthoCam);

    for (let i = 0; i < bloomLevels; i++) {
      const src = i === 0 ? bloomA[0] : bloomA[i - 1];
      if (i > 0) {
        // Downsample previous level into bloomA[i]
        blurMat.uniforms.uTex.value = src.texture;
        blurMat.uniforms.uDir.value.set(1, 0);
        blurMat.uniforms.uTexel.value.set(1 / bloomA[i].width, 1 / bloomA[i].height);
        renderer.setRenderTarget(bloomB[i]);
        renderer.render(blurScene, orthoCam);

        blurMat.uniforms.uTex.value = bloomB[i].texture;
        blurMat.uniforms.uDir.value.set(0, 1);
        renderer.setRenderTarget(bloomA[i]);
        renderer.render(blurScene, orthoCam);
      } else {
        blurMat.uniforms.uTex.value = bloomA[0].texture;
        blurMat.uniforms.uDir.value.set(1, 0);
        blurMat.uniforms.uTexel.value.set(1 / bloomA[0].width, 1 / bloomA[0].height);
        renderer.setRenderTarget(bloomB[0]);
        renderer.render(blurScene, orthoCam);

        blurMat.uniforms.uTex.value = bloomB[0].texture;
        blurMat.uniforms.uDir.value.set(0, 1);
        renderer.setRenderTarget(bloomA[0]);
        renderer.render(blurScene, orthoCam);
      }
    }

    // 4. Final composite to canvas
    finalMat.uniforms.uCenter.value.copy(portalScreenPos);
    finalMat.uniforms.uRadialBlur.value = radialBlur;
    finalMat.uniforms.uChroma.value = chroma;
    finalMat.uniforms.uBloomStrength.value = bloomStrength;
    finalMat.uniforms.uFlash.value = flash;
    finalMat.uniforms.uTime.value = time;
    if (grade) {
      finalMat.uniforms.uExposure.value = grade.exposure;
      finalMat.uniforms.uContrast.value = grade.contrast;
      finalMat.uniforms.uSaturation.value = grade.saturation;
      finalMat.uniforms.uLift.value.copy(grade.lift);
      finalMat.uniforms.uGain.value.copy(grade.gain);
    }

    renderer.setRenderTarget(prevTarget);
    renderer.render(finalScene, orthoCam);
  }

  return {
    rtNext,
    rtMain,
    setSize,
    render,
  };
}
