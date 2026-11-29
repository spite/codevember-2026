# 29 — Portal

**Prompt:** Portal  
**Date:** 2026-11-29

Continuous high-speed flight through massive luminous geometric portals that dynamically unfold ahead of the camera and seamlessly bridge four procedural worlds: **Space** (stars, volumetric nebulas, tumbling meteorites), **Water** (dark choppy ocean, golden wake, drifting embers), **Clouds** (curved planet-horizon cumulus deck, aurora stratosphere, crackling plasma highway), and **Abstract Blocks** (dense radial megastructure corridor).

Each portal opens from a blazing spark into nested concentric or stepped geometric frames (circle, square, triangle, or tall monolith slit), displaying the live next 3D world inside the aperture with subtle rim refraction, shockwave rings, radial light streaks, and sparks.

## Controls

- **Pointer**: Subtle flight parallax & banking
- **Hold Click / Space**: Warp boost (accelerates flight, widens FOV, intensifies radial blur and streaks)
- **N**: Force-open the next portal immediately
- **M** / sound button: Toggle the soundtrack (the procedural drone soundscape is a separate GUI checkbox, off by default)
- **R**: Randomize seed / next sequence
- **GUI**: Scene selector/lock, portal shape selector, flight speed, portal cadence, and bloom/blur controls

## Notable

- **Precalculated 3D fluid nebula**: Runs 52 steps of the shared `SmokeGrid` Navier-Stokes solver (`48³` atlas) at startup with an advected warm/cool gas field, then raymarches the 3D fluid atlas in world space for parallax fly-through nebula filaments.
- **Physical Gerstner ocean & cratered asteroids**: 6-wave trochoidal Gerstner ocean with analytical normals, backlit subsurface crest translucency, Schlick Fresnel reflections, and lacy crest foam; 3 procedural triaxial asteroid archetypes with planar fractures, impact craters, and screen-space regolith micro-bump.
- **Pixel-seamless dual-world portal crossing**: Synchronized C¹ camera trajectory, matched next-world state, and depth-tested HDR aperture projection with zero artificial flash hiding the transition.
- **Soundtrack**: `sound/soundtrack.mp3` ("Epic Sci-Fi Cinematic Track", 2:50, looped). It downloads as a load step and starts only once the first frame is up and every world has finished compiling in the background.
