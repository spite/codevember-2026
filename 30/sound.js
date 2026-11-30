// Sample-based sound (CC0 recordings from freesound.org, see README): a wind bed following the wind and gusts, granular
// crumbling and sifting driven by how many grains come loose, a soft patter as they land, and whooshes for gusts.
// The AudioContext is created on load and resumes on the first gesture; nothing plays before arm() (the first frame).
import { nativeRandom } from "modules/random.js";

const SETS = { bed: 1, crumble: 3, patter: 2, gust: 3 };
const MASTER = 0.8;
// Detach and landing rates (fractions of all grains a second) that sound at full level.
const CRUMBLE_FULL = 0.3;
const PATTER_FULL = 0.15;

export function createSound({ base = "./sounds/", enabled = true, onProgress } = {}) {
  let ctx = null;
  let master = null;
  let on = enabled;
  let paused = false;
  let armed = false;
  const buffers = {};
  let bed = null;
  let lastGust = -1;
  let crumbleDue = 0;
  let patterDue = 0;
  // fn(event) receives each grain and whoosh instead of it playing (tests count them that way, silently).
  let logger = null;
  // Last targets, for tests: bed gain and cutoff, and the crumble and patter levels (0..1.3).
  const levels = { bed: 0, cutoff: 0, crumble: 0, patter: 0 };

  const files = Object.entries(SETS).flatMap(([name, n]) => Array.from({ length: n }, (_, i) => ({ name, i })));
  let fetched = 0;
  for (const file of files) {
    file.data = fetch(`${base}${file.name}-${file.i}.mp3`)
      .then((res) => res.arrayBuffer())
      .finally(() => onProgress?.(++fetched / files.length));
    file.data.catch(() => {});
  }
  const downloaded = Promise.allSettled(files.map((f) => f.data));

  async function start() {
    if (ctx) return;
    ctx = new AudioContext();
    if (paused) ctx.suspend();
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18;
    comp.ratio.value = 3;
    master = ctx.createGain();
    master.gain.value = on ? MASTER : 0;
    master.connect(comp).connect(ctx.destination);
    ctx.addEventListener("statechange", dropGesture);
    dropGesture();
    await Promise.all(
      files.map(async ({ name, i, data }) => {
        try {
          (buffers[name] ??= [])[i] = await ctx.decodeAudioData(await data);
        } catch (e) {
          console.warn("sound", name, i, e);
        }
      }),
    );
  }

  const gesture = () => {
    start();
    if (!paused) ctx?.resume();
  };
  // iOS only unlocks audio on touchend/click.
  const GESTURES = ["pointerdown", "touchend", "click", "keydown"];
  for (const type of GESTURES) window.addEventListener(type, gesture, { capture: true });
  function dropGesture() {
    if (ctx?.state !== "running") return;
    for (const type of GESTURES) window.removeEventListener(type, gesture, { capture: true });
    ctx.removeEventListener("statechange", dropGesture);
  }

  const running = () => ctx?.state === "running";
  const rand = (a, b) => a + (b - a) * nativeRandom();
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

  // "crumble" draws on the two pours, "crackle" on the third crumble recording (dry leaves).
  function pickBuffer(name, i) {
    if (name === "crackle") return pickBuffer("crumble", 2);
    i ??= Math.floor(nativeRandom() * (name === "crumble" ? 2 : SETS[name]));
    return buffers[name]?.[i] ?? buffers[name]?.find(Boolean);
  }

  // The looping bed through a low-pass, started once armed and running.
  function startBed() {
    const buffer = pickBuffer("bed", 0);
    if (bed || !buffer) return;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 600;
    filter.Q.value = 0.4;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    src.connect(filter).connect(gain).connect(master);
    src.start(ctx.currentTime, rand(0, buffer.duration));
    bed = { src, filter, gain };
  }

  // Fades the bed out and stops it; update() starts a fresh one (from silence) once sound is back on.
  function stopBed() {
    if (!bed) return;
    const t = ctx.currentTime;
    bed.gain.gain.cancelScheduledValues(t);
    bed.gain.gain.setValueAtTime(bed.gain.gain.value, t);
    bed.gain.gain.linearRampToValueAtTime(0, t + 0.15);
    bed.src.stop(t + 0.2);
    bed = null;
  }

  // One grain: a short slice of a granular recording with a smooth envelope.
  function grain(name, { gain, length, rate, cutoff, pan, delay }) {
    if (logger) return logger({ name, gain, length, rate, cutoff });
    if (!running()) return;
    const buffer = pickBuffer(name);
    if (!buffer) return;
    const now = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = rate;
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = cutoff;
    filter.Q.value = 0.5;
    const g = ctx.createGain();
    const attack = Math.min(0.03, length * 0.3);
    g.gain.setValueAtTime(0, now);
    g.gain.linearRampToValueAtTime(gain, now + attack);
    g.gain.setValueAtTime(gain, now + length - attack * 1.5);
    g.gain.linearRampToValueAtTime(0, now + length);
    const p = ctx.createStereoPanner();
    p.pan.value = pan;
    src.connect(filter).connect(g).connect(p).connect(master);
    const span = length * rate;
    src.start(now, rand(0, Math.max(0, buffer.duration - span - 0.05)));
    src.stop(now + length + 0.02);
  }

  // kind: "sweep" (the gust that clears the heap) or "gust" (G); strength about 1..2.
  function whoosh(kind, strength = 1) {
    if (!on || paused || !armed) return;
    // Any recording but the last one.
    let i = Math.floor(nativeRandom() * (lastGust < 0 ? SETS.gust : SETS.gust - 1));
    if (lastGust >= 0 && i >= lastGust) i++;
    lastGust = i;
    const gain = (kind === "sweep" ? 0.42 : 0.3) * clamp(strength / 1.8, 0.4, 1.2) * rand(0.85, 1.1);
    const rate = rand(0.88, 1.06);
    if (logger) return logger({ name: `whoosh-${kind}`, gain, rate, i });
    // Dropped unless audible now, so a whoosh asked for while paused or suspended never plays late.
    if (!running()) return;
    const buffer = pickBuffer("gust", i);
    if (!buffer) return;
    const now = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = rate;
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 2400;
    const g = ctx.createGain();
    g.gain.value = gain;
    src.connect(filter).connect(g).connect(master);
    src.start(now);
  }

  // wind, gust: as the scene has them; detach, land: grains coming loose and landing, as fractions of all a second.
  function update(dt, { wind = 0, gust = 0, detach = 0, land = 0 }) {
    const w = clamp(wind / 1.2, 0, 1);
    const g = clamp(gust / 2, 0, 1);
    levels.bed = 0.05 + 0.09 * w + 0.22 * g;
    levels.cutoff = 380 + 900 * w + 1800 * g;
    levels.crumble = clamp(detach / CRUMBLE_FULL, 0, 1.3);
    levels.patter = clamp(land / PATTER_FULL, 0, 1.3);
    if (!armed || !on || paused || dt <= 0) return;
    if (running()) {
      startBed();
      if (bed) {
        const t = ctx.currentTime;
        bed.gain.gain.setTargetAtTime(levels.bed, t, 0.25);
        bed.filter.frequency.setTargetAtTime(levels.cutoff, t, 0.25);
      }
    }

    // Crumbling: sparse dry crackle at a trickle, a steady sift once the front is cutting in.
    const c = levels.crumble;
    crumbleDue = c > 0.02 ? crumbleDue + dt * (3 + 16 * c) : 0;
    while (crumbleDue >= 1) {
      crumbleDue -= 1;
      const crackle = nativeRandom() < 0.18;
      grain(crackle ? "crackle" : "crumble", {
        gain: (0.08 + 0.16 * Math.sqrt(c)) * rand(0.55, 1) * (crackle ? 0.7 : 1),
        length: rand(0.09, 0.26),
        rate: rand(0.82, 1.12),
        cutoff: 2600 + 3200 * Math.min(1, c),
        pan: rand(-0.35, 0.35),
        delay: rand(0, 0.05),
      });
    }

    // Patter: short soft ticks of grains landing on the heap.
    const p = levels.patter;
    patterDue = p > 0.02 ? patterDue + dt * 18 * p : 0;
    while (patterDue >= 1) {
      patterDue -= 1;
      grain("patter", {
        gain: (0.05 + 0.08 * Math.sqrt(p)) * (nativeRandom() < 0.1 ? 1.6 : rand(0.4, 1)),
        length: rand(0.03, 0.08),
        rate: rand(0.85, 1.15),
        cutoff: rand(1800, 3200),
        pan: rand(-0.5, 0.5),
        delay: rand(0, 0.03),
      });
    }
  }

  function setEnabled(value) {
    on = value;
    if (!master) return;
    master.gain.setTargetAtTime(on ? MASTER : 0, ctx.currentTime, 0.05);
    if (!on) stopBed();
  }

  function setPaused(value) {
    paused = value;
    if (!ctx) return;
    if (paused) ctx.suspend();
    else ctx.resume();
  }

  start();

  return {
    downloaded,
    // Called on the first frame: nothing sounds before it.
    arm: () => (armed = true),
    update,
    whoosh,
    setEnabled,
    setPaused,
    setLogger: (fn) => (logger = fn),
    levels,
    get enabled() {
      return on;
    },
    // Worth feeding rates to: armed, on, not paused, and audible (or logged).
    get active() {
      return armed && on && !paused && (running() || !!logger);
    },
    get running() {
      return running();
    },
  };
}
