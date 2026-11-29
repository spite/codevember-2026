// The soundtrack: one looping track, downloaded and decoded while the page loads, played only from play(). The
// AudioContext is created on load: it runs at once if the browser allows it, otherwise it starts on the first gesture.
import { fetchWithProgress } from "common";

export function createMusic({ url = new URL("./sound/soundtrack.mp3", import.meta.url).href, onProgress, volume = 0.7 } = {}) {
  let ctx = null;
  let gain = null;
  let on = true;
  let buffer = null;
  let wanted = false;
  let started = false;
  let failed = false;
  let startAt = 0;
  const data = fetchWithProgress(url, onProgress).then((r) => r.arrayBuffer());
  data.catch(() => (failed = true));

  async function init() {
    ctx = new AudioContext();
    gain = ctx.createGain();
    gain.gain.value = 0;
    gain.connect(ctx.destination);
    try {
      buffer = await ctx.decodeAudioData((await data).slice(0));
      if (wanted) begin();
    } catch (e) {
      failed = true;
      console.warn("music unavailable", e);
    }
  }

  // Starts the loop once it is decoded and play() has been called; a suspended context holds it at 0 s until it runs
  function begin() {
    if (!buffer || started) return;
    started = true;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(gain);
    source.start();
    startAt = ctx.currentTime;
    fadeTo(on ? volume : 0, 0.6);
  }

  function fadeTo(v, tc = 0.15) {
    if (!gain) return;
    const t = ctx.currentTime;
    gain.gain.cancelScheduledValues(t);
    gain.gain.setTargetAtTime(v, t, tc);
  }

  init();
  // A gesture may resume the context during loading, but nothing plays until play()
  const resume = () => {
    if (ctx && ctx.state === "suspended") ctx.resume();
  };
  for (const e of ["pointerdown", "touchend", "click", "keydown"]) addEventListener(e, resume, { capture: true });

  return {
    loaded: data,
    play() {
      wanted = true;
      begin();
    },
    // Seconds into the track as heard: 0 until it plays (also while waiting for a gesture), null if it can't play
    get time() {
      if (failed) return null;
      if (!started || ctx.state !== "running") return Math.max(0, started ? ctx.currentTime - startAt : 0);
      const heard = ctx.currentTime - startAt - Math.max(0, (ctx.outputLatency || ctx.baseLatency || 0) - 1 / 60);
      return Math.max(0, heard);
    },
    // Track length in seconds (0 until decoded)
    get duration() {
      return buffer ? buffer.duration : 0;
    },
    get enabled() {
      return on;
    },
    // Not waiting for a gesture
    get running() {
      return !!ctx && ctx.state === "running";
    },
    setEnabled(v) {
      on = v;
      if (started) fadeTo(on ? volume : 0);
    },
  };
}
