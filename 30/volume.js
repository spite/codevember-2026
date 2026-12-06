// Main-thread side of volumeWorker.js: the live coarse volume (a 3D texture fluid.js, ash.js and the sculpture read)
// and the hi-res bake of the untouched shape that the sculpture shader marches.
import {
  Data3DTexture,
  RGBAFormat,
  RedFormat,
  HalfFloatType,
  UnsignedByteType,
  LinearFilter,
  ClampToEdgeWrapping,
  Vector3,
  DataUtils,
} from "three";

const IDLE_CHECK = 1;

function volumeTexture(data, size, format, type = HalfFloatType) {
  const t = new Data3DTexture(data, size, size, size);
  t.format = format;
  t.type = type;
  t.minFilter = LinearFilter;
  t.magFilter = LinearFilter;
  t.wrapS = t.wrapT = t.wrapR = ClampToEdgeWrapping;
  t.unpackAlignment = 1;
  t.needsUpdate = true;
  return t;
}

// Uploads slices z0..z1 of an already uploaded volume texture (three re-uploads a whole Data3DTexture).
function uploadSlices(renderer, texture, z0, z1) {
  const props = renderer.properties.get(texture);
  if (!props.__webglTexture || texture.version !== props.__version) {
    texture.needsUpdate = true;
    return;
  }
  const gl = renderer.getContext();
  const { width: w, height: h, data } = texture.image;
  const comps = texture.format === RGBAFormat ? 4 : 1;
  renderer.state.bindTexture(gl.TEXTURE_3D, props.__webglTexture);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const format = comps === 4 ? gl.RGBA : gl.RED;
  const type = texture.type === HalfFloatType ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
  gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, z0, w, h, z1 - z0 + 1, format, type, data, z0 * w * h * comps);
}

function createVolumeSystem({ renderer, G = 48, hiRes = 128 } = {}) {
  const N3 = G * G * G;
  // Per node: live SDF, ash, dust burst, original SDF.
  const gpuVol = new Uint16Array(N3 * 4);
  const texture = volumeTexture(gpuVol, G, RGBAFormat);
  // Where the erosion has reached, dilated by a few nodes: 1 near it, 0 on the untouched piece.
  const gpuNear = new Uint8Array(N3);
  const nearTexture = volumeTexture(gpuNear, G, RedFormat, UnsignedByteType);
  // The untouched shape's exact SDF at hiRes^3 over the same box; replaced on each build.
  let origTexture = volumeTexture(new Uint16Array(8), 2, RedFormat);

  let pool = { vol: new Uint16Array(N3 * 4), near: new Uint8Array(N3) };

  // Node-centred volume box in sculpture-local space: min corner and edge length.
  const boxMin = new Vector3(-1.6, -1.6, -1.6);
  const box = { min: boxMin, size: 3.2 };
  // Bounds the shader marches within: the untouched solid's, shrunk to where the carved solid can still be.
  const aabb = { min: new Vector3(-1, -1, -1), max: new Vector3(1, 1, 1), version: 0 };
  const origMin = new Vector3(-1, -1, -1);
  const origMax = new Vector3(1, 1, 1);

  let worker = null;
  // The last build posted, re-sent to a fresh worker if the worker fails to load or dies.
  let lastBuild = null;
  let retries = 0;
  let busy = false;
  let generation = 0;
  let waiters = [];
  let reserved = 0;
  let building = null;
  let pendingDt = 0;
  let lastDissolve = 0;
  let onProgress = null;
  let buildResolve = null;
  // The last step changed nothing; steps pause until an input changes, with a check every IDLE_CHECK seconds.
  let settled = false;
  let settledFor = 0;
  let lastAutoErode = true;
  let lastIgnite = -1;
  // solid: share of solid nodes left; solidNodes: their count; dry: some node has dried.
  const state = { solid: 1, solidNodes: 1, dry: false, onMesh: null };
  // Worker and build timings (ms) of the last update, for profiling.
  const timings = { step: 0, pack: 0, bake: 0, build: 0 };

  function notifyWaiters() {
    if (waiters.length === 0) return;
    const list = waiters;
    waiters = [];
    for (const r of list) r();
  }

  function finishBuild(result) {
    if (!buildResolve) return;
    const r = buildResolve;
    buildResolve = null;
    r(result);
  }

  function onWorkerMessage(e) {
    const msg = e.data;
    if (msg.type === "progress") {
      if (msg.gen === generation && onProgress) onProgress(msg.f);
      return;
    }

    pool = { vol: msg.vol, near: msg.near };
    busy = false;

    if (msg.type === "error") {
      console.error(`Dissolve: volume worker failed: ${msg.message}`);
      finishBuild(null);
      notifyWaiters();
      return;
    }
    if (msg.type !== "volume") {
      notifyWaiters();
      return;
    }
    retries = 0;

    if (msg.gen === generation) {
      settled = msg.changed === false;
      if (msg.zRange) {
        const [z0, z1] = msg.zRange;
        gpuVol.set(msg.vol.subarray(z0 * G * G * 4, (z1 + 1) * G * G * 4), z0 * G * G * 4);
        uploadSlices(renderer, texture, z0, z1);
      }
      if (msg.nearChanged) {
        gpuNear.set(msg.near);
        uploadSlices(renderer, nearTexture, 0, G - 1);
      }
      boxMin.fromArray(msg.box.center).subScalar(msg.box.bound);
      box.size = msg.box.bound * 2;
      state.solid = msg.solid;
      state.solidNodes = msg.solidNodes;
      state.dry = msg.dry;
      timings.step = msg.stepMs ?? 0;
      timings.subSteps = msg.subSteps ?? 1;
      timings.pack = msg.packMs ?? 0;
      const o = msg.build?.orig;
      if (o) {
        if (origTexture.image.width === o.R) {
          origTexture.image.data = o.data;
          origTexture.needsUpdate = true;
        } else {
          origTexture.dispose();
          origTexture = volumeTexture(o.data, o.R, RedFormat);
        }
        origMin.fromArray(o.aabbMin);
        origMax.fromArray(o.aabbMax);
        timings.bake = msg.build.bakeMs;
      }
      const lb = msg.liveBox;
      if (lb) {
        aabb.min.set(Math.max(origMin.x, lb[0]), Math.max(origMin.y, lb[1]), Math.max(origMin.z, lb[2]));
        aabb.max.set(Math.min(origMax.x, lb[3]), Math.min(origMax.y, lb[4]), Math.min(origMax.z, lb[5]));
        aabb.max.max(aabb.min);
      } else {
        aabb.min.copy(origMin);
        aabb.max.copy(origMin);
      }
      aabb.version++;
      state.onMesh?.();
    }
    if (msg.build) finishBuild(msg.gen === generation ? msg.build : null);

    notifyWaiters();
  }

  // A failed load (no message) or a crash takes the transferred buffers with it: start a fresh worker with new ones
  // and rebuild the current shape, so the page never stays stuck on a piece that can't dissolve.
  function onWorkerError(e) {
    console.error(`Dissolve: volume worker ${e.message ? `crashed: ${e.message}` : "failed to load"}`);
    worker.terminate();
    pool ??= { vol: new Uint16Array(N3 * 4), near: new Uint8Array(N3) };
    const retry = lastBuild && lastBuild.gen === generation && retries < 3;
    if (!retry) {
      spawnWorker();
      busy = false;
      finishBuild(null);
      notifyWaiters();
      return;
    }
    retries++;
    setTimeout(() => {
      spawnWorker();
      if (lastBuild.gen !== generation) {
        busy = false;
        finishBuild(null);
        notifyWaiters();
        return;
      }
      pendingDt = 0;
      lastDissolve = 0;
      settled = false;
      state.solid = 1;
      postWithPool(lastBuild);
    }, 400 * retries);
  }

  function spawnWorker() {
    worker = new Worker(new URL("./volumeWorker.js", import.meta.url), { type: "module" });
    worker.onmessage = onWorkerMessage;
    worker.onerror = onWorkerError;
  }
  spawnWorker();

  function postWithPool(payload) {
    const p = pool;
    pool = null;
    busy = true;
    worker.postMessage({ ...payload, gen: generation, vol: p.vol, near: p.near }, [p.vol.buffer, p.near.buffer]);
  }

  function waitMessage() {
    return new Promise((resolve) => waiters.push(resolve));
  }

  // Builds a shape and makes it the live volume; resolves with its build data once packed, or null if superseded.
  async function runBuild({ name, key, count }, progress) {
    const myGen = ++generation;
    // Reserved while waiting, so step() can't take the pool between the idle check and the post.
    reserved++;
    while (busy || !pool) await waitMessage();
    reserved--;
    if (myGen !== generation) return null;
    onProgress = progress;
    pendingDt = 0;
    lastDissolve = 0;
    settled = false;
    state.solid = 1;
    const t0 = performance.now();
    const built = new Promise((resolve) => (buildResolve = resolve));
    lastBuild = { type: "build", name, key, G, count, hiRes, gen: myGen };
    postWithPool(lastBuild);
    const result = await built;
    timings.build = performance.now() - t0;
    onProgress = null;
    return result;
  }

  function buildAsync(shape, progress = null) {
    const run = runBuild(shape, progress);
    building = run;
    const clear = () => {
      if (building === run) building = null;
    };
    run.then(clear, clear);
    return run;
  }

  // Restarts the live shape; waits out any build first, and is skipped if a newer build replaced the shape.
  async function resetAsync() {
    while (building) await building.catch(() => {});
    const myGen = generation;
    reserved++;
    while (busy || !pool) await waitMessage();
    reserved--;
    if (myGen !== generation || building) return;
    const done = waitMessage();
    pendingDt = 0;
    lastDissolve = 0;
    settled = false;
    state.solid = 1;
    postWithPool({ type: "reset" });
    await done;
  }

  // Non-blocking: while the worker is busy, dt accumulates and goes with the next step, which sub-steps it.
  function step(dt, state) {
    if (dt > 0) pendingDt = Math.min(1, pendingDt + dt);
    if (busy || !pool || reserved > 0 || pendingDt <= 0) return false;
    const brushing = !!state.rayActive && (state.brushSpeed ?? 0) > 0.005;
    const same = state.dissolve === lastDissolve && !!state.autoErode === lastAutoErode && state.igniteMode === lastIgnite;
    if (settled && same && !brushing && settledFor < IDLE_CHECK) {
      settledFor += pendingDt;
      pendingDt = 0;
      return false;
    }
    settledFor = 0;
    lastAutoErode = !!state.autoErode;
    lastIgnite = state.igniteMode;
    const stepDt = pendingDt;
    pendingDt = 0;
    const from = lastDissolve;
    lastDissolve = state.dissolve;
    postWithPool({
      type: "step",
      dt: stepDt,
      dissolveFrom: from,
      dissolve: state.dissolve,
      autoErode: !!state.autoErode,
      speed: state.speed ?? 1.0,
      bwX: state.burnWindDir.x,
      bwY: state.burnWindDir.y,
      bwZ: state.burnWindDir.z,
      igniteMode: state.igniteMode,
      rayActive: !!state.rayActive,
      roX: state.localRayOrig.x,
      roY: state.localRayOrig.y,
      roZ: state.localRayOrig.z,
      rdX: state.localRayDir.x,
      rdY: state.localRayDir.y,
      rdZ: state.localRayDir.z,
      brushSpeed: state.brushSpeed ?? 0,
      brushRadius: state.brushRadius ?? 0.42,
    });
    return true;
  }

  // Live SDF at a sculpture-local point, trilinear over the nodes.
  function sdfAt(x, y, z) {
    const s = (G - 1) / box.size;
    const fx = Math.min(G - 1.001, Math.max(0, (x - boxMin.x) * s));
    const fy = Math.min(G - 1.001, Math.max(0, (y - boxMin.y) * s));
    const fz = Math.min(G - 1.001, Math.max(0, (z - boxMin.z) * s));
    const x0 = fx | 0, y0 = fy | 0, z0 = fz | 0;
    const tx = fx - x0, ty = fy - y0, tz = fz - z0;
    const node = (ix, iy, iz) => DataUtils.fromHalfFloat(gpuVol[(ix + G * (iy + G * iz)) * 4]);
    const lerp = (a, b, t) => a + (b - a) * t;
    const plane = (iz) =>
      lerp(lerp(node(x0, y0, iz), node(x0 + 1, y0, iz), tx), lerp(node(x0, y0 + 1, iz), node(x0 + 1, y0 + 1, iz), tx), ty);
    return lerp(plane(z0), plane(z0 + 1), tz);
  }

  // Whether a sculpture-local ray (unit direction) meets the live solid.
  function raycast(o, d) {
    const lo = [boxMin.x, boxMin.y, boxMin.z];
    let tNear = 0, tFar = Infinity;
    const oa = [o.x, o.y, o.z], da = [d.x, d.y, d.z];
    for (let k = 0; k < 3; k++) {
      const inv = 1 / (da[k] || 1e-7);
      const t0 = (lo[k] - oa[k]) * inv, t1 = (lo[k] + box.size - oa[k]) * inv;
      tNear = Math.max(tNear, Math.min(t0, t1));
      tFar = Math.min(tFar, Math.max(t0, t1));
    }
    for (let t = tNear, i = 0; t < tFar && i < 96; i++) {
      const v = sdfAt(o.x + d.x * t, o.y + d.y * t, o.z + d.z * t);
      if (v < 0.02) return true;
      t += Math.max(0.015, v * 0.72);
    }
    return false;
  }

  return {
    G,
    hiRes,
    box,
    aabb,
    // Solid nodes left; 0 once nothing of the piece can show.
    drawCount: () => state.solidNodes,
    texture,
    nearTexture,
    get origTexture() {
      return origTexture;
    },
    state,
    timings,
    buildAsync,
    resetAsync,
    raycast,
    step,
  };
}

export { createVolumeSystem };
