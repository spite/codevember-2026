# 30 — Dissolve

November 30, 2026 · Prompt: *Dissolve*

A carved sculpture floats over a studio floor, dries out and crumbles into dry ash. A front moves through its volume:
ahead of it the surface bleaches, goes chalky and opens into fine craquelure; behind it the piece breaks into grains
and dust that the wind carries downwind, where they settle into a heap on the floor. About every other piece is
confetti: plain outside, but behind a thin shell it is packed with coloured paper, so the cut face turns colourful and
the heap becomes a drift of paper chips. Then a gust sweeps the heap away and the next piece fades in.

## Controls

- **Move the mouse over the shape** (desktop): dissolve it under the cursor; over the floor, stir up the settled ash
- **Drag your finger across the shape** (touch): dissolve it; a drag that starts off the shape orbits
- **Drag** / **scroll**: orbit and zoom
- **G**: a gust of wind
- **D**: replay the dissolve (an intact piece starts at once; otherwise the heap is swept and the same piece comes back)
- **R**: a new piece, through the full change cycle
- **M** / sound button: sound on or off
- **Space**: pause; **F**: fullscreen; **Tab**: hide the UI; **P**: screenshot (Shift+P at 2x)

## Pieces

- **Shapes**: eight SDF sculptures: `gyroid` (a perforated gyroid shell), `knot` (a trefoil that swells on its
  lobes), `arch` (a groin-vaulted pavilion with an oculus), `vessel` (a fluted amphora), `toroid` (a twisted ribbon on
  a saddle), `coral` (a branching colony) and `crystal` (quartz points on a matrix rock, which always crumbles from the
  top down so its flakes cascade over it), and `suzanne` (Blender's monkey from the shared baked 96³ SDF, turned to
  face the camera).
- **Materials**: `alabaster`, `obsidian`, `terracotta`, `bronze`, `porcelain`, `basalt`, each with its own veins, its
  own dry crust (chalk that keeps the hue, tarnish on bronze, frost on obsidian) and its own ash colour.
- **Color layers**: `none`, `strata` (sandstone bands by depth, about one piece in ten) or `confetti` (about one in
  two), with six confetti sets: `fiesta`, `candy`, `marigold`, `riso`, `bauhaus` and `foil` (metallic gold, silver and
  rose). The colours lie in wavy layers and pockets with chips of the others mixed in; flakes carry the colour of where
  they were, as thin paper chips.
- **Studio**: `dark` (default, a near-black cyc with the key pooling on the floor) or `light` (a warm grey paper cyc).
  Both are baked at load and a switch eases over 1.4 s.
- Dissolve mode (`windward`, `bottom`, `top`, `center`, `organic`), wind, wind angle, vorticity, gravity (about one
  piece in four is light, so its dust hangs longer), brush size, ash size and spin are in the panel.

## The change cycle

R, the randomize button, auto change ("Change every", 20 s by default) and `app.nextLook()` all go through one cycle:
the piece finishes dissolving in its own look (sped up to about 2.6 s), the airborne dust settles, the heap holds for a
beat, then a gust peels it off the floor and out of frame. The grains are read back from the GPU against the camera
frustum, and only once none is on screen, the haze is gone and nothing of the piece is drawn is the new seed drawn and
the shape built in the worker, unseen. The new piece then fades in over 1.1 s with a small settle, holds and starts
drying. Panel edits apply at once.

## Notable

- The erosion runs in a worker on a coarse 48³ signed distance grid (the same on every tier, so a piece dissolves
  alike everywhere), uploaded as a 3D texture that the sculpture, the grains and the wind all read. There is no mesh:
  the piece is raymarched inside its bounding box. The untouched shape is its exact SDF baked once per piece into an
  R16F 3D texture (64³, 96³, 128³ or 160³ by tier, exact in a band round the surface); the erosion carves it chip by
  chip, each chip breaking out whole to a scooped floor once the erosion at its centre passes its own threshold, so
  broken faces meet the intact surface and each other in sharp stepped edges, with no seam between two surfaces. The
  march refines its hit by bisection and a secant step, uses alpha to coverage on silhouettes, starts from the prepass
  depth in the main pass, and writes its depth in every pipeline pass (`fragmentHit`), so shadows, AO/GI and velocity
  see the true surface.
- The front's timing per voxel mixes the dissolve mode, noise and a support bias (tips before what holds them up),
  normalised by the solid's mass so the piece is eaten at an even rate, and broken into chunks a few voxels across.
  Pieces it cuts loose dry at once and crumble from their open faces inward, and walls thinner than about two voxels
  crumble once the erosion reaches them, so nothing floats free and no paper-thin shell is left standing.
- The wind is the shared `SmokeGrid` solver on a grid over the floor, with the spinning live volume as its
  obstacle: advection, a prevailing wind with a boundary layer and unsteady shear at the inflow, vorticity
  confinement, and a Jacobi pressure solve, so the air wraps around the piece and pours through its holes.
- 32,768 to 196,608 GPU grains by quality tier, in four size classes, ride that wind with size-dependent drag and settling speed, land, and
  splat into a 128² deposit map on the floor; grains on the heap slide down slopes past the angle of repose, so the
  heap grows as a real drift.
- A half-resolution haze marches the wind grid's dust density along each ray and is composited by depth.
- The fine dust is drawn as its own light mesh of octahedra without shadows, and no grain is simulated or drawn until
  the piece starts to erode.
- Render scale is capped per tier (1.5 device pixels per CSS pixel on high, 1.25 medium, 1 low) and steps down further
  while frames run slower than about 45 fps; `?capture`, `?size`, `?w` and `?dpr` keep a fixed resolution.
- Sound is driven by the simulation: how many grains come loose and land each second is counted on the GPU and read
  back four times a second.

## Sounds

All CC0 (Creative Commons 0), from freesound.org, trimmed, levelled and converted to mono mp3 in `sounds/`:

- `bed-0`: "Looping Gentle Wind Ambience on an Open Desert Plain.wav" by dhallcomposer — https://freesound.org/people/dhallcomposer/sounds/697217/
- `crumble-0`: "SAND POUR.wav" by nicoproson — https://freesound.org/people/nicoproson/sounds/627070/
- `crumble-1`: "pouring sugar.wav" by davahey — https://freesound.org/people/davahey/sounds/98794/
- `crumble-2`: "Crumbling dry leaves.wav" by Elandre01 — https://freesound.org/people/Elandre01/sounds/594381/
- `patter-0`: "sandfall5.wav" by Wagna — https://freesound.org/people/Wagna/sounds/326304/
- `patter-1`: "Salt pour.wav" by xenognosis — https://freesound.org/people/xenognosis/sounds/137259/
- `gust-0`: "gust of wind.wav" by Tony B kksm — https://freesound.org/people/Tony%20B%20kksm/sounds/80937/
- `gust-1`: "Short Wind/Air Woosh | A gust of wind" by NIKOKnecht — https://freesound.org/people/NIKOKnecht/sounds/569109/
- `gust-2`: "Wind Gust" by crashoverride6 — https://freesound.org/people/crashoverride6/sounds/146932/
