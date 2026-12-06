# 29 — Portal

November 29, 2026 · Prompt: *Portal*

A continuous flight through a chain of worlds, each reached through a portal that traces itself open ahead of the
camera and shows the next world, live, inside it. Crossing is seamless: the camera flies straight through the
aperture into the world it was showing. The sequence follows the soundtrack: a crossing lands on each section of
the song.

Nine worlds, each with several compositions and palettes, so a revisit looks new:

- **Space**: a fluid-simulated nebula, asteroid belts, ancient rings, comets
- **Water**: an open ocean of sharp-crested waves between islands and monoliths
- **Cloud Spires**: towers and bridges standing out of a cloud sea
- **Clouds**: an aurora over a cloud deck, with floating ruins
- **Mountain Peaks**: eroded alpine valleys (a baked erosion heightfield, `tools/erode.mjs`), snow, marched valley mist, a badlands canyon
- **Abstract Blocks**: a corridor of hanging slabs and light lines
- **Desert Dunes**: dune fields with standing stones
- **Volcanic Rift**: lava fissures, steam columns, ash
- **Mirror Light Grid**: a mirror floor under arches of light, mirror walls, turning frames, towers and a hovering hero solid

## Controls

- **Start screen**: pick the quality (High: the device pixel ratio; Medium: ¾ of it, at most 1; Low: half of Medium) and the mode, then Go
  - **Soundtrack**: worlds and crossings follow the song
  - **On the beat**: the same worlds, plus a new look of the current world every two beats (every four in the slower
    stretches, none in the intro and outro)
  - **Free mode**: no music and no portals: the flight stays in one world; R picks another world, N a new look of it
  - **Infinite**: the other days' auto change, with no music: after "Change every" seconds with no portal, the next portal starts tracing a full leg ahead and the flight reaches it 7.76 s later; R and N still pick a new world or a new look at once. Worlds come from a shuffled bag of all nine, so every world shows before any repeats, and the next world is always a different one
- **Pointer**: parallax and banking
- **R**: a random world and sequence (leaves the song's order)
- **N**: a new look of the current world
- **M** / sound button: the soundtrack
- **T**: the song timeline (debug), to jump to any section
- **Space**: pause (the music pauses with it)

## Notable

- The next world renders into its own target, scissored to the portal's box on screen; the portal's aperture, a
  depth-tested mesh in the current world, samples it at its own pixel, so the hole is a window. The world after next is prepared and warmed up on a quiet frame, so a crossing does no work.
- The flight follows the song's clock: a leg holds until its portal must appear to cross on the next section
  boundary, and catches up when slow frames leave it behind.
- Distant geometry fades into the sky behind it, never rises out of the horizon: each world mixes far terrain into
  its actual sky colour for that direction.
- The nebula is a 3D fluid simulation (the shared `SmokeGrid` solver) run at startup and raymarched in world space;
  more are generated in the background while the portal is not yet showing the next world.
- The mirror grid reflects the scene with a planar mirror camera into a mipmapped MSAA target, blurred by distance
  to the reflected object; its light strips light the floor analytically, integrated along each strip.
- Every world's shaders compile in parallel behind the loading screen; the music starts once they're ready.
- Soundtrack: `sound/soundtrack.mp3`, made by spite with Lyria 3.5 (2:50, looped).
