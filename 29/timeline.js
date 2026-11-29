// Debug player for the soundtrack: play/pause, time, and a scrubber showing each section's world; click or drag to jump.
const LABELS = {
  space: "Space",
  water: "Water",
  spires: "Spires",
  clouds: "Clouds",
  peaks: "Peaks",
  blocks: "Blocks",
  dunes: "Dunes",
  volcanic: "Volcanic",
  grid: "Grid",
};

const fmt = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;

export function createTimeline({ schedule, length, onSeek, onPlayPause }) {
  const el = document.createElement("div");
  el.style.cssText =
    "position:fixed;top:12px;left:12px;right:12px;z-index:20;display:none;font:11px/1.2 system-ui,sans-serif;color:#fff;user-select:none;touch-action:none";
  const top = document.createElement("div");
  top.style.cssText = "display:flex;align-items:center;gap:8px;margin:0 0 4px 0;text-shadow:0 1px 2px #000";
  const play = document.createElement("button");
  play.style.cssText = "width:26px;height:22px;border:0;border-radius:4px;background:rgba(0,0,0,0.55);color:#fff;font:12px system-ui;cursor:pointer;padding:0";
  play.addEventListener("pointerdown", (e) => e.stopPropagation());
  play.addEventListener("click", (e) => {
    e.stopPropagation();
    onPlayPause();
  });
  const readout = document.createElement("span");
  top.append(play, readout);
  const bar = document.createElement("div");
  bar.style.cssText = "position:relative;height:30px;border-radius:6px;overflow:hidden;background:rgba(0,0,0,0.55);cursor:pointer";
  el.append(top, bar);

  let len = length;
  const segs = [];
  function build() {
    bar.replaceChildren();
    segs.length = 0;
    // The last section wraps through the loop, so it is drawn at both ends
    const spans = schedule.map((s, i) => ({ world: s.world, a: s.at, b: i + 1 < schedule.length ? schedule[i + 1].at : len }));
    spans.unshift({ world: schedule[schedule.length - 1].world, a: 0, b: schedule[0].at });
    spans.forEach((sp, i) => {
      const d = document.createElement("div");
      d.style.cssText = `position:absolute;top:0;bottom:0;left:${(sp.a / len) * 100}%;width:${((sp.b - sp.a) / len) * 100}%;` +
        "border-left:1px solid rgba(255,255,255,0.5);box-sizing:border-box;" +
        "padding:3px 4px;overflow:hidden;white-space:nowrap";
      d.innerHTML = `${LABELS[sp.world] || sp.world}<br><span style="opacity:.6">${fmt(sp.a)}</span>`;
      bar.append(d);
      segs.push({ ...sp, d, base: i % 2 ? 0.1 : 0.18 });
    });
    bar.append(head);
  }
  const head = document.createElement("div");
  head.style.cssText = "position:absolute;top:0;bottom:0;width:2px;margin-left:-1px;background:#ffcf6a;box-shadow:0 0 6px #ffcf6a";
  build();

  const timeAt = (e) => {
    const r = bar.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * len;
  };
  let dragging = false;
  bar.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    dragging = true;
    bar.setPointerCapture(e.pointerId);
    onSeek(timeAt(e));
  });
  bar.addEventListener("pointermove", (e) => dragging && onSeek(timeAt(e)));
  bar.addEventListener("pointerup", () => (dragging = false));
  document.body.append(el);

  return {
    get visible() {
      return el.style.display !== "none";
    },
    setVisible(v) {
      el.style.display = v ? "block" : "none";
    },
    // t: seconds into the track; world / next: names; length: the decoded track's length
    update(t, world, next, length, running) {
      if (el.style.display === "none") return;
      if (length && Math.abs(length - len) > 0.01) {
        len = length;
        build();
      }
      head.style.left = `${(t / len) * 100}%`;
      for (const s of segs) s.d.style.background = t >= s.a && t < s.b ? "rgba(255,190,90,0.35)" : `rgba(255,255,255,${s.base})`;
      play.textContent = running ? "❚❚" : "▶";
      readout.textContent = `${fmt(t)} / ${fmt(len)} · ${LABELS[world] || world} → ${LABELS[next] || next}`;
    },
  };
}
