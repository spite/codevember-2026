// Main-thread side of volumeWorker.js: the live sculpture geometry and the slice-atlas texture fluid.js and ash.js read.
import {
  BufferGeometry,
  BufferAttribute,
  DynamicDrawUsage,
  DataTexture,
  RGBAFormat,
  HalfFloatType,
  LinearFilter,
  ClampToEdgeWrapping,
  Sphere,
  Vector3,
  DataUtils,
} from "three";

const MAX_VERTS = 90000;
const MAX_INDICES = 360000;
const IDLE_CHECK = 1;

function createVolumeSystem({ G = 48, tilesX = 8, tilesY = 6, bound = 1.6, skinRes = 128 } = {}) {
  const W = G * tilesX;
  const H = G * tilesY;

  const gpuPos = new Float32Array(MAX_VERTS * 3);
  const gpuNorm = new Float32Array(MAX_VERTS * 3);
  const gpuVol = new Float32Array(MAX_VERTS * 2);
  const gpuIdx = new Uint32Array(MAX_INDICES);

  const posAttr = new BufferAttribute(gpuPos, 3);
  const normAttr = new BufferAttribute(gpuNorm, 3);
  const volAttr = new BufferAttribute(gpuVol, 2);
  const idxAttr = new BufferAttribute(gpuIdx, 1);
  posAttr.setUsage(DynamicDrawUsage);
  normAttr.setUsage(DynamicDrawUsage);
  volAttr.setUsage(DynamicDrawUsage);
  idxAttr.setUsage(DynamicDrawUsage);

  const geometry = new BufferGeometry();
  geometry.setAttribute("position", posAttr);
  geometry.setAttribute("normal", normAttr);
  geometry.setAttribute("aVolInfo", volAttr);
  geometry.setIndex(idxAttr);
  geometry.setDrawRange(0, 0);
  geometry.boundingSphere = new Sphere(new Vector3(0, 0, 0), bound * 1.8);

  // The fine skin of the untouched piece (skin.js), replaced on each build.
  const skinGeometry = new BufferGeometry();
  skinGeometry.boundingSphere = new Sphere(new Vector3(0, 0, 0), bound * 1.8);

  const gpuAtlas = new Uint16Array(W * H * 4);
  const texture = new DataTexture(gpuAtlas, W, H, RGBAFormat, HalfFloatType);
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  texture.needsUpdate = true;

  // Buffers shuttled to and from the worker.
  let pool = {
    positions: new Float32Array(MAX_VERTS * 3),
    normals: new Float32Array(MAX_VERTS * 3),
    volAttrs: new Float32Array(MAX_VERTS * 2),
    indices: new Uint32Array(MAX_INDICES),
    atlas: new Uint16Array(W * H * 4),
  };

  // Node-centred volume box in sculpture-local space: min corner and edge length, as the live atlas has it.
  const boxMin = new Vector3(-bound, -bound, -bound);
  const box = { min: boxMin, size: bound * 2 };

  const worker = new Worker(new URL("./volumeWorker.js", import.meta.url), { type: "module" });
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
  // Fraction of the shape's solid nodes still inside, from the latest mesh.
  // dry: some node has started drying, so the material needs its dry detail; skin: some of the skin is still untouched.
  const state = { solid: 1, dry: false, skin: false, onMesh: null };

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

  // Uploads only the used start of an attribute.
  function uploadRange(attr, count) {
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, count);
    attr.needsUpdate = true;
  }

  worker.onmessage = (e) => {
    const msg = e.data;
    if (msg.type === "progress") {
      if (msg.gen === generation && onProgress) onProgress(msg.f);
      return;
    }

    pool = {
      positions: msg.positions,
      normals: msg.normals,
      volAttrs: msg.volAttrs,
      indices: msg.indices,
      atlas: msg.atlas,
    };
    busy = false;

    if (msg.type === "error") {
      console.error(`Dissolve: volume worker failed: ${msg.message}`);
      finishBuild(null);
      notifyWaiters();
      return;
    }
    if (msg.type !== "mesh") {
      notifyWaiters();
      return;
    }

    if (msg.gen === generation) {
      settled = msg.changed === false;
      const vc = msg.vCount;
      const ic = msg.iCount;
      if (vc > 0 && ic > 0) {
        gpuPos.set(msg.positions.subarray(0, vc * 3));
        gpuNorm.set(msg.normals.subarray(0, vc * 3));
        gpuVol.set(msg.volAttrs.subarray(0, vc * 2));
        gpuIdx.set(msg.indices.subarray(0, ic));
        uploadRange(posAttr, vc * 3);
        uploadRange(normAttr, vc * 3);
        uploadRange(volAttr, vc * 2);
        uploadRange(idxAttr, ic);
      }
      geometry.setDrawRange(0, ic);

      gpuAtlas.set(msg.atlas);
      texture.needsUpdate = true;
      boxMin.fromArray(msg.box.center).subScalar(msg.box.bound);
      box.size = msg.box.bound * 2;
      geometry.boundingSphere.center.fromArray(msg.box.center);
      geometry.boundingSphere.radius = msg.box.bound * Math.sqrt(3);
      state.solid = msg.solid;
      state.dry = msg.dry;
      state.skin = msg.skin;
      const sk = msg.build?.skin;
      if (sk) {
        skinGeometry.dispose();
        skinGeometry.setAttribute("position", new BufferAttribute(sk.positions, 3));
        skinGeometry.setAttribute("normal", new BufferAttribute(sk.normals, 3));
        skinGeometry.setIndex(new BufferAttribute(sk.indices, 1));
        skinGeometry.boundingSphere.copy(geometry.boundingSphere);
      }
      state.onMesh?.();
    }
    if (msg.build) finishBuild(msg.gen === generation ? msg.build : null);

    notifyWaiters();
  };

  worker.onerror = (e) => {
    console.error(`Dissolve: volume worker crashed: ${e.message}`);
    finishBuild(null);
    notifyWaiters();
  };

  function postWithPool(payload) {
    const p = pool;
    pool = null;
    busy = true;
    worker.postMessage(
      {
        ...payload,
        gen: generation,
        positions: p.positions,
        normals: p.normals,
        volAttrs: p.volAttrs,
        indices: p.indices,
        atlas: p.atlas,
      },
      [
        p.positions.buffer,
        p.normals.buffer,
        p.volAttrs.buffer,
        p.indices.buffer,
        p.atlas.buffer,
      ],
    );
  }

  function waitMessage() {
    return new Promise((resolve) => waiters.push(resolve));
  }

  // Builds a shape and makes it the live volume; resolves with its build data once meshed, or null if superseded.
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
    const built = new Promise((resolve) => (buildResolve = resolve));
    postWithPool({ type: "build", name, key, G, tilesX, tilesY, count, skinRes });
    const result = await built;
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

  // Live SDF at a sculpture-local point, trilinear over the atlas nodes.
  function sdfAt(x, y, z) {
    const s = (G - 1) / box.size;
    const fx = Math.min(G - 1.001, Math.max(0, (x - boxMin.x) * s));
    const fy = Math.min(G - 1.001, Math.max(0, (y - boxMin.y) * s));
    const fz = Math.min(G - 1.001, Math.max(0, (z - boxMin.z) * s));
    const x0 = fx | 0, y0 = fy | 0, z0 = fz | 0;
    const tx = fx - x0, ty = fy - y0, tz = fz - z0;
    const node = (ix, iy, iz) => DataUtils.fromHalfFloat(gpuAtlas[(((iz / tilesX) | 0) * G + iy) * W * 4 + ((iz % tilesX) * G + ix) * 4]);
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
    tilesX,
    tilesY,
    box,
    geometry,
    skinGeometry,
    // Indices drawn: the eroded mesh, plus the skin while any of it is untouched.
    drawCount: () => geometry.drawRange.count + (state.skin ? skinGeometry.index?.count ?? 0 : 0),
    texture,
    state,
    buildAsync,
    resetAsync,
    raycast,
    step,
  };
}

export { createVolumeSystem };
