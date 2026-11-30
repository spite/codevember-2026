# 30 · Dissolve

*30 November 2026 — Prompt: Dissolve*

A carved sculpture dries out and crumbles into dry ash, carried off by a 3D wind field. Each piece starts intact above the studio floor. A dissolve front moves through its volume: the surface ahead of it bleaches and cracks, and behind it the piece breaks into matte flakes and fine dust. The dust wraps around what is left of the form, sheds eddies in its wake, and settles downwind into drifts on the floor.

Seven procedural volumetric SDF sculptures (`gyroid`, `knot`, `arch`, `vessel`, `toroid`, `coral`, `crystal`) are extracted with Surface Nets and paired with both a 3D GPU Navier-Stokes fluid solver (`fluid.js`) and a stateful GPU volumetric particle system (`ash.js`). The eroding sculpture acts as a live dynamic obstacle inside the 3D fluid grid: as holes and cavities dissolve open, airflow pours through them in real time. With `Wind` set to `0`, the sculpture turns into a fragile standing volumetric ash ghost that holds its form until you raise the wind, trigger a gust, or stir a vortex through it with the cursor.

## Controls

- **Drag** to orbit, **scroll** to zoom
- **Move cursor** over the sculpture to inject wind vortices that blow ash and settled dust away
- **G** — trigger a gust of wind
- **D** — replay the dissolve (an intact piece starts at once; otherwise the dust is cleared and the same piece comes back)
- **R** — a new piece: the current one finishes dissolving in its own look (sped up to about 3 s), a gust clears its dust out of frame, then the new shape and material fade in
- **M** — toggle the sound
- **Space** — pause / resume

## Notable

- Change cycle (R, the randomize button, auto change, `app.nextLook()`): dissolve in the old look → airborne dust settles → a gust sweeps the heap out of frame (checked against the camera frustum by reading the grains back) and stragglers fade → only then is the new seed drawn and the shape built in the worker, unseen → a studio change eases in over the arrival → the new piece fades in with a slight settle, holds about 2 s and starts drying. Requests during a change are coalesced. Panel edits still apply at once. Auto change ("Change every", default 20 s) times the whole cycle.
- Pieces the front cuts loose dry at once and crumble from the face where they were cut, at about the front's own mass rate, so thin shapes (knot, coral, crystal) last about as long as bulky ones.
- Real 3D GPU Navier-Stokes Eulerian fluid solver (`fluid.js`, `48³` / `32³` slice atlas): dynamic solid-sculpture obstacle mask from the sculpture's 3D SDF + dissolve field, RK2 semi-Lagrangian advection, upwind boundary-layer inflow, 3D vorticity confinement for rolling eddies and Kármán wakes, warm-started Jacobi pressure projection, and cursor jet injection.
- Shared 3D volumetric dissolve field (`burnField.js`) synchronizing the `PipelineMaterial` sculpture erosion (desiccation, dry cellular fissures, shrinking matte ash crust, porous interior) with the fluid obstacle mask and the GPU particle volume.
- Instanced tumbling dry-ash flakes and fine dust rendered through `PipelineMaterial` with curved vertex normals, jagged procedural flake silhouettes, grazing dusty sheen, aerodynamic Stokes drag toward the live 3D velocity grid, and real cast shadows onto the sculpture and studio floor.
- Two studios (`Studio` in the panel): a dark cyc with the key pooling on the floor, and a light warm-grey paper cyc. Both are baked at load and a switch eases between them.
- Each material has its own ash colour, taken from its body (warm terracotta ash, dark grey obsidian ash, bronze ash with a hint of patina).
- Six curated sculptural materials (`alabaster`, `obsidian`, `terracotta`, `bronze`, `porcelain`, `basalt`) and five dissolve modes (`windward`, `bottom`, `top`, `center`, `organic`).
- Confetti (`Color layers: confetti`, about one piece in four at random): the outside keeps its plain material, but behind a thin shell the volume is packed with paper confetti from one of six sets (`fiesta`, `candy`, `marigold`, `riso`, `bauhaus`, `foil` with metallic gold, silver and rose). The colours lie in wavy layers and pockets that step through the set, with a few pieces of the other colours mixed in. As the front carves in, the cut face shows them, and the flakes that come off carry the colour of where they were, as thin paper chips (foil ones metallic), so the heap becomes a colourful drift. The dust haze keeps the material's ash colour.
- Sound, all from CC0 recordings: a soft wind bed whose level and brightness follow the wind and gusts; granular crumbling and sifting (short slices of sand and sugar pours, with a little dry-leaf crackle) whose density follows how many grains come loose each second, read back from the GPU; a soft patter of grains landing on the heap, following the landing rate; and a whoosh for the sweep gust and for G. On by default; M or the button toggles it, and pausing freezes it.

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
