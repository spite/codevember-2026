// Procedural WebAudio soundscape: per-world ambient drone + warp swell + portal crossing boom/whoosh.

const WORLD_PROFILES = {
  space: { baseFreq: 55, detune: 7, filterHz: 320, noiseGain: 0.03, noiseHz: 420 },
  water: { baseFreq: 49, detune: 11, filterHz: 260, noiseGain: 0.08, noiseHz: 340 },
  clouds: { baseFreq: 65.4, detune: 5, filterHz: 480, noiseGain: 0.06, noiseHz: 780 },
  blocks: { baseFreq: 43.65, detune: 14, filterHz: 390, noiseGain: 0.04, noiseHz: 620 },
  spires: { baseFreq: 58.27, detune: 6, filterHz: 440, noiseGain: 0.07, noiseHz: 680 },
  peaks: { baseFreq: 51.91, detune: 9, filterHz: 360, noiseGain: 0.09, noiseHz: 540 },
  dunes: { baseFreq: 61.74, detune: 4, filterHz: 310, noiseGain: 0.07, noiseHz: 490 },
  crystal: { baseFreq: 73.42, detune: 12, filterHz: 620, noiseGain: 0.025, noiseHz: 1100 },
  volcanic: { baseFreq: 41.2, detune: 16, filterHz: 240, noiseGain: 0.08, noiseHz: 290 },
  grid: { baseFreq: 69.3, detune: 3, filterHz: 540, noiseGain: 0.03, noiseHz: 920 },
};

export function createAudioEngine() {
  let ctx = null;
  let master = null;
  let oscA = null;
  let oscB = null;
  let subOsc = null;
  let droneFilter = null;
  let noiseFilter = null;
  let noiseGain = null;
  let enabled = false;

  function init() {
    if (ctx) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    ctx = new AudioCtx();

    master = ctx.createGain();
    master.gain.value = 0.0001;
    master.connect(ctx.destination);

    droneFilter = ctx.createBiquadFilter();
    droneFilter.type = "lowpass";
    droneFilter.frequency.value = 320;
    droneFilter.Q.value = 1.8;
    droneFilter.connect(master);

    const droneGain = ctx.createGain();
    droneGain.gain.value = 0.16;
    droneGain.connect(droneFilter);

    oscA = ctx.createOscillator();
    oscA.type = "sawtooth";
    oscA.frequency.value = 55;
    oscA.connect(droneGain);
    oscA.start();

    oscB = ctx.createOscillator();
    oscB.type = "triangle";
    oscB.frequency.value = 110;
    oscB.detune.value = 7;
    oscB.connect(droneGain);
    oscB.start();

    subOsc = ctx.createOscillator();
    subOsc.type = "sine";
    subOsc.frequency.value = 27.5;
    const subGain = ctx.createGain();
    subGain.gain.value = 0.22;
    subOsc.connect(subGain);
    subGain.connect(master);
    subOsc.start();

    // Filtered pink-ish noise bed for wind / surf / warp whoosh
    const bufLen = ctx.sampleRate * 2;
    const buf = ctx.createBuffer(1, bufLen, ctx.sampleRate);
    const data = buf.getChannelData(0);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    for (let i = 0; i < bufLen; i++) {
      const white = Math.random() * 2 - 1;
      b0 = 0.997 * b0 + white * 0.029;
      b1 = 0.985 * b1 + white * 0.032;
      b2 = 0.950 * b2 + white * 0.048;
      data[i] = (b0 + b1 + b2 + white * 0.18) * 0.6;
    }
    const noiseSrc = ctx.createBufferSource();
    noiseSrc.buffer = buf;
    noiseSrc.loop = true;

    noiseFilter = ctx.createBiquadFilter();
    noiseFilter.type = "bandpass";
    noiseFilter.frequency.value = 420;
    noiseFilter.Q.value = 0.9;

    noiseGain = ctx.createGain();
    noiseGain.gain.value = 0.04;

    noiseSrc.connect(noiseFilter);
    noiseFilter.connect(noiseGain);
    noiseGain.connect(master);
    noiseSrc.start();
  }

  function setEnabled(next) {
    enabled = !!next;
    if (enabled) {
      init();
      if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
    }
    if (master && ctx) {
      master.gain.setTargetAtTime(enabled ? 0.55 : 0.0001, ctx.currentTime, 0.15);
    }
  }

  function toggle() {
    setEnabled(!enabled);
    return enabled;
  }

  function update({ worldName, boost, openProgress }) {
    if (!enabled || !ctx || ctx.state !== "running") return;
    const p = WORLD_PROFILES[worldName] || WORLD_PROFILES.space;
    const now = ctx.currentTime;

    oscA.frequency.setTargetAtTime(p.baseFreq * (1 + boost * 0.12), now, 0.25);
    oscB.frequency.setTargetAtTime(p.baseFreq * 2 * (1 + boost * 0.15), now, 0.25);
    oscB.detune.setTargetAtTime(p.detune + openProgress * 10, now, 0.2);
    subOsc.frequency.setTargetAtTime(p.baseFreq * 0.5, now, 0.3);

    const cutoff = p.filterHz * (1 + boost * 1.9 + openProgress * 0.9);
    droneFilter.frequency.setTargetAtTime(cutoff, now, 0.12);
    noiseFilter.frequency.setTargetAtTime(p.noiseHz * (1 + boost * 1.6 + openProgress * 0.8), now, 0.12);
    noiseGain.gain.setTargetAtTime(p.noiseGain * (1 + boost * 2.2 + openProgress * 0.8), now, 0.12);
  }

  function triggerCrossing() {
    if (!enabled || !ctx || ctx.state !== "running") return;
    const now = ctx.currentTime;

    // Deep sub-bass portal impact boom
    const boomOsc = ctx.createOscillator();
    const boomGain = ctx.createGain();
    boomOsc.type = "sine";
    boomOsc.frequency.setValueAtTime(115, now);
    boomOsc.frequency.exponentialRampToValueAtTime(30, now + 0.55);

    boomGain.gain.setValueAtTime(0.001, now);
    boomGain.gain.linearRampToValueAtTime(0.45, now + 0.02);
    boomGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.75);

    boomOsc.connect(boomGain);
    boomGain.connect(master);
    boomOsc.start(now);
    boomOsc.stop(now + 0.8);

    // High shimmer chime sweep
    const shimmer = ctx.createOscillator();
    const shimmerGain = ctx.createGain();
    shimmer.type = "triangle";
    shimmer.frequency.setValueAtTime(520, now);
    shimmer.frequency.exponentialRampToValueAtTime(180, now + 0.45);
    shimmerGain.gain.setValueAtTime(0.001, now);
    shimmerGain.gain.linearRampToValueAtTime(0.11, now + 0.03);
    shimmerGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.5);

    shimmer.connect(shimmerGain);
    shimmerGain.connect(master);
    shimmer.start(now);
    shimmer.stop(now + 0.55);
  }

  return {
    setEnabled,
    toggle,
    update,
    triggerCrossing,
    isEnabled: () => enabled,
  };
}
