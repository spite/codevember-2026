# 28 — Hive

November 28, 2026 · Prompt: *Hive*

Bee-built comb grown inside a geometric form, after the comb sculptures bees build inside acrylic cases. A 3D
reaction-diffusion splits the shape into two interleaved channels; the comb is the sheet between them, thickened,
opened up with round holes and cut flat where it meets the shape's faces, so the form stays legible. Cells cover
both sides of every sheet. Each comb is somewhere between dry, dusty wax in a white gallery and full, capped,
honey-glazed comb under a warm backlight.

## Controls

- **Drag on the piece**: turn it (trackball, with momentum); it lifts off the plinth to turn
- **Drag elsewhere / scroll**: orbit and zoom the camera
- **R**: a new comb, with a new shape, pattern, sizes, honey and case
- **G**: a new comb with the same settings
- **C**: the glass case
- **Space**: pause

## Notable

- The comb builds in a worker: reaction-diffusion (36³–40³), surface nets, and cell sites relaxed over the sheet
  into a mostly hexagonal packing. The page keeps running while it builds.
- Cells are drawn in the fragment shader by marching into a 3D Voronoi of those sites (parallax), with cell walls,
  floors, honey surfaces and caps, so the mesh stays light.
- Three patterns: Wild sheets and Labyrinth grow curved sheets; Coral comb diffuses three times slower, a denser
  pattern of tubes and closed cells. Openings are round holes centred on the sheets, clear of the faces; the slider
  opens more of them.
- Honey fill picks which cells hold honey (in patches), how high, and which are capped. Honey colour comes from
  absorption along the refracted path through it. Randomized pieces lean full.
- The room keeps its paint; the fill changes its light: an even white gallery when dry, a warm key pool in a dark
  room when full. The key stays behind the piece from the camera, swaying to either side, with the environment
  turned to match, so the comb is always lit through; a weaker back light adds to the glow.
- The glass case is a screen pass traced against the shape's distance field; an invisible copy in the shadow map
  gives it a partial shadow.
- A change lifts the piece, case and all, out of frame in its own look; the new one comes down onto the plinth and
  the camera reframes to fit it, starting as soon as the new build arrives.
- Shapes include Suzanne and a skull (day 25's distance field, made solid with its sockets kept open, and smoothed).
- The untouched source zip is in `28_v0/` (not committed).
