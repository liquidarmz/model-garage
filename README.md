# Model Garage

Got a model in pieces? Drop in the file and print it whole.

Masks and figurines often come split into parts so they fit a bed or print more easily. Model Garage notices that, solves the puzzle, fuses the joints and gives you one solid, multicolor model:

1. **Drop the file.** 3MF, STL, OBJ or PLY, or several files at once.
2. **Watch the pieces go together.** Turn the model to check it. Joints that could go more than one way are listed; click one to try the next fit.
3. **Add a picture if you have one.** A photo or screenshot of the finished model, with or right after the file. The pieces are checked against it, and the 3D view turns to the same angle so you can compare them side by side. One picture is enough.
4. **Make it one piece.** Seams, sockets and old connector holes are filled. Paint and filament colors stay, and you can change the color of any piece.
5. **Download for Bambu Studio**, already placed on your printer's plate. If full size does not fit, it is shrunk to the biggest size that does, and the other ways to print it are one click away.

Files that are really a set or a kit are left alone.

**Edit by hand** opens the older step-by-step tools: chop, connect, paint, print, rejoin and workshop.

## Run it

```bash
npm install
npm run dev      # http://localhost:5173
npm test         # geometry, cutting, connectors, 3MF round-trip
npm run build    # static site in dist/
```

Everything runs in the browser. Your model file and your pictures of it are never uploaded. When you ask Claude for a cut or color plan on the hosted page, pictures of the model and your note are sent to Claude.

## How the puzzle is solved

1. **Clues in the file.** A Bambu project may remember an assembly view or the coordinates the model was designed in. Those are used as hints, never trusted blindly.
2. **Flat cuts.** Cut faces are matched by outline, holes, wall slope and color.
3. **Pegs, sockets, ball joints and curved cuts.** Every pair of pieces is tried against each other from many starting positions. A fit scores by how much surface mates, how little the pieces run into each other, and how well the joint *locks*: a true joint cannot slide, a chance fit can.
4. **Sculpted ends.** Pieces nothing else could place are compared by their relief: a hand that was cut out of a microphone leaves its own imprint there. Surfaces made for each other lie together all over, while chance ones mostly pass a millimeter apart, and that tells them apart.
5. **The whole puzzle.** The best arrangement of all pieces together wins, so one lucky pair cannot spoil it. Pairs are tried in parallel workers.
6. **The picture.** The model is found in it by outline and color, the angle it was taken from is worked out, and a piece only moves when the picture clearly speaks for it and the shapes do not firmly object. No AI is involved.
7. **Fusing.** Gaps, sockets and leftover connector holes are filled, bits that float just off the model are tied on, and stray lumps that touch nothing are left out (it says so).

Tried on real files:

| Goes together right | Partly | Wrong or not possible |
| --- | --- | --- |
| Majora's Mask, Dr. Doom helmet, POP figure, Biggie, ODB, Weezy, HeiHei, DMX (21 pieces), Road Runner, Pigeon, Mario hat, World Cup trophy, phone stand | Grogu (one fingernail stays loose) | Iron Man mask of 18 thin plates and Katana (the app calls these a best guess), Iron Doom (left apart), Vegeta (75 pieces, the limit is 60) |

Limits: thin plates and pieces that only meet edge to edge give the solver too little to go on; join those by hand. Up to 30 pieces are tried against each other.

## How the ways to print are compared

1. **Read.** Every object in the file, with its plate, its paint (including triangles a slicer brush split into several colors) and its layer height, walls and infill.
2. **Recognize.** Matching cut faces mean a split model, which is fused back into one body. Files that were each saved at the origin, and so sit inside one another, are spread out first and matched by shape only. Three or more identical pieces mean a kit, which is left alone. Colors that change at set heights lock the model exactly as it came.
3. **Turn.** Each part is tried on its flat sides, square to the axes and leaning, about 50 ways. For painted parts the color changes in every layer are counted too, because that is where the time goes: the same rabbit in four colors took 6 hours with the colors stacked and 24 hours with them side by side.
4. **Nest.** Real outlines are packed on the plate, with a corner kept for the prime tower and room for two-nozzle printers' reach.
5. **Estimate.** Hours and grams come from the sliced outline, skin, supports, color changes and purge. The rates in `tuning.ts` were fitted to 37 plates sliced in Bambu Studio 2.9.2 and OrcaSlicer 2.4.2. On those plates hours were off by 6% on average for color prints (23% at worst) and 9% for single-color prints (29% at worst).
6. **Rank.** By hours, waste and seams together. A fused figure stands on its feet unless turning it saves a lot or makes it a good deal bigger.

Limits: rates are for plain PLA with a 0.4 mm nozzle and the standard profile. Flat pictures with very fine detail can take twice the estimate (a 1.8 million triangle one was guessed at 3.6 h and sliced at 7.6 h). Support weight on tall hollow parts tends to come out low. Support blockers and enforcers from the file are kept only while a part stands as it came; painted supports are not carried over. Exports always use a 0.4 mm nozzle. The planner does not check strength.

## Tools for editing by hand

| Step | What it does |
| --- | --- |
| Drop | Reads STL, OBJ, PLY and 3MF (including Bambu/Orca projects that keep meshes in separate files). Fixes common problems automatically: inside-out faces, tiny gaps, loose dust (it tells you how much it dropped), missing faces. Colors painted in Bambu Studio or Orca come along. Shows size, triangle count and whether the model fits your printer. |
| Chop | **Ask Claude** (on the hosted page): Claude looks at the model from all sides, names its parts and picks seams from a numbered set the app measured; you can add instructions in plain words. Without Claude, the app suggests up to three plans: **Hidden seams** (cuts at natural narrow points), **Fewest parts** (only what is needed to fit), **Easy printing** (level cuts that sit flat). Each plan is scored on hidden seams, printability and simplicity, and every seam explains why it was chosen. You can slide, tilt or remove any seam. A cut only affects the spot it goes through, so a raised arm beside the neck stays on; untick "Cut only this spot" to cut everything in line. |
| Connect | Dowel (with separate pins), pin, socket, dovetail rail, snap-fit, and magnet pockets. Size, clearance and count are automatic or set by hand, and each seam can use a different type. Connectors are kept clear of the outer wall. |
| Paint | Up to the number of filaments your printer supports. Whole-part fill, smart fill (stops at sharp edges) and a brush. Paint stays on when you move seams, add connectors, turn, scale or mirror. |
| Print | Turns each part so a flat cut face sits on the plate, lays parts out across as many plates as needed, and exports a 3MF with per-triangle filament paint that Bambu Studio and Orca read. |

## Rejoining a split model

1. **Read** every piece and repair it. Open flat cuts are capped; a badly damaged piece is rebuilt from its outline, with softer detail. The panel says what was done to each piece.
2. **Match** cut faces by outline, holes, wall slope and color, and put the pieces together. Loose pins and dowels are recognized and left out. Joints that could go more than one way are marked "worth a look": try the next fit, turn it, add back missing height, or click two faces to join them by hand.
3. **Fuse**: flat gaps up to 5 mm are bridged edge to edge, curved seams are closed up to the distance you set, and old pin, dowel, dovetail and magnet holes inside the joint are filled. Real hollows stay hollow.
4. **Check**: the report confirms one sealed body, and lists gaps closed, holes filled and any weak seam.

Pieces keep their paint, or each can get its own filament for a one-piece multicolor print. The result can go straight to Print, or be cut again somewhere better.

Limits: up to 60 pieces; surface detail lost in a wide gap is bridged smoothly, not re-sculpted.

Undo and redo (Ctrl/Cmd+Z, Shift to redo) cover cuts, connectors and paint. Turning, scaling, mirroring or opening a file starts a fresh history. **Save project** writes a `.garage` file; drop it back in to carry on.

## Printer data

| Printer | Build volume used (mm) | Source |
| --- | --- | --- |
| Bambu Lab P2S | 256 x 256 x 256 | [Bambu wiki](https://wiki.bambulab.com/en/p2s/manual/p2s-faq) |
| Bambu Lab X2D | 256 x 256 x 260 (single nozzle) | [3D Printing Industry](https://3dprintingindustry.com/news/bambu-lab-launches-x2d-dual-nozzle-3d-printer-targeting-reduced-post-processing-and-material-waste-251005/) |
| Bambu Lab H2C | 305 x 320 x 325 (single nozzle) | [3D Printing Industry](https://3dprintingindustry.com/news/bambu-lab-launches-the-new-h2c-multi-material-3d-printer-technical-specifications-and-pricing-246509) |
| Bambu Lab H3C | 330 x 320 x 325 | [3D Printing Industry](https://3dprintingindustry.com/news/bambu-lab-launches-h3c-technical-specifications-and-pricing-256200/) |
| Snapmaker U1 | 270 x 270 x 270 | [Snapmaker](https://www.snapmaker.com/snapmaker-u1/specs) |

A 5 mm margin is kept from the plate edge when checking fit.

## How the smart cut works

The model is sliced 40 times in nine directions (level, upright and diagonal). Regions that sit on top of each other are linked, so the app knows what each cut would free, and whether it frees anything at all. Each possible cut is scored on:

- **Narrowing**: how much thinner the spot is than what it joins (necks, wrists, waists).
- **Visibility**: the share of viewing angles the seam can be seen from, measured on the model.
- **Seam length**: shorter seams are easier to hide and clean up.
- **Balance**: no slivers.
- **Room for connectors**: a 5 mm connector plus a 1.6 mm wall must fit.
- **Level cut**: horizontal cuts give parts a flat base to print on.

The planner splits parts that are too big for your printer first, then (depending on the plan) keeps splitting at strong narrow points. Plans are scored by simulating the split and estimating how much overhang each part has when printed on its cut face. Good cuts are then tilted and nudged a little to find a shorter, better hidden seam.

## Code layout

```
src/core/       geometry kernel, no UI (tested in Node)
  geometry.ts     Manifold (WebAssembly) wrapper: solids, planes, sections
  loaders.ts      STL / OBJ / PLY / 3MF readers
  repair.ts       closes holes and open cuts
  rejoin.ts       matches split pieces and fuses them
  flatFaces.ts    finds and compares cut faces
  seam.ts         fills seams and leftover connector holes
  bvh.ts          nearest-point and inside tests on a mesh
  mat.ts          rigid moves
  planner.ts      compares print plans for a printer
  pose.ts         ways to stand a part, footprints
  pack.ts         nests footprints on plates
  layers.ts       per-layer outline, area, colors, supports
  estimate.ts     hours and grams (rates in tuning.ts)
  flush.ts        purge volume between two colors
  paintTree.ts    slicer brush paint inside a triangle
  project3mf.ts   full slicer projects (settings in templates/)
  smartcut.ts     cut candidates, planner, plan scoring
  localCut.ts     cuts one spot and leaves the rest of the plane alone
  visibility.ts   how much of a seam can be seen
  paintTransfer.ts  puts paint back after the geometry changes
  project.ts      .garage project files
  pipeline.ts     applies cuts and connectors in order
  connectors.ts   connector shapes and placement
  orient.ts       print orientation, support estimate, plate layout
  paint.ts        per-triangle filament painting
  export3mf.ts    3MF writer with slicer paint codes
  printers.ts     printer profiles, slicer plate grid
  engine.ts       owns all solids for the open model (frees WASM memory)
  worker.ts       runs the engine in a Web Worker
src/app/        React UI (store, viewport, panels)
tests/          Vitest suite
```

## Tested

Fused models, downloaded from the app for a P2S and sliced in Bambu Studio 2.9.2. Not printed yet.

| Model | Pieces | Size | App's estimate | Sliced |
| --- | --- | --- | --- | --- |
| Biggie | 6 | 61% | 43.8 h | 43.1 h, 941 g |
| Weezy | 6 | 58% | 40.5 h | 38.5 h, 727 g |
| ODB | 6 | 58% | 51 h 30 min | 50.0 h, 927 g |
| Road Runner | 15 | 67% | 42.3 h | 39.9 h, 775 g |
| Majora's Mask | 4 | 67% | 57 h | 54.5 h, 854 g |
| HeiHei | 10 | 100% | 21.5 h | 21.1 h, 433 g |
| World Cup trophy | 7 | 68% | 22.8 h | 21.6 h, 420 g |
| POP | 8 | 100% | 5.8 h | 5.5 h, 113 g |

Most of that time and filament is color changes: ODB itself is 360 g.

Planner exports sliced for real, in Bambu Studio 2.9.2 on Linux with the same settings on both sides of a row: 0.4 mm nozzle and the standard profile unless the row says otherwise. None of these has been printed yet. The mask was also sliced for a P2S scaled to 83% (140 h estimated, 144 h sliced) and recut into four (178 h and 178 h).

| Model | Printer | As it came | Best plan |
| --- | --- | --- | --- |
| Large helmet in two halves | H2S, 0.6 mm nozzle, the file's own settings | 21.3 h, 953 g | Turned: 17.3 h, 718 g |
| Mask in four painted pieces, nine colors | H3C | 42.9 h, 987 g, 3 plates | Pieces nested: 33.2 h, 773 g, 1 plate. Rejoined: 41.2 h, 927 g, 1 plate, nothing to glue |
| Phone stand in five parts | P2S | 1.75 h, 70 g | Turned: 1.40 h, 67 g. Rejoined: 1.60 h, 65 g, nothing to glue |
| Two-color figure in eight parts | P2S | 3.1 h, 70 g, 2 plates | No faster way found: turned is 3.3 h, 76 g on 1 plate |
| Two stand kits | P2S | 3.1 h and 3.3 h | No real gain, and the app says so |

- Liquid's Gear5 figure (1.45M triangles): loads in about 5 s, plans in about 7 s, cuts with dowels in about 10 s per plan, all off the main thread.
- A painted mask split in four (1.6M triangles, nine colors): loads in about 12 s, matches with no help in about 12 s, fuses into one sealed part in about 40 s, and gets new cuts for a P2S in about 80 s.
- Sample figure plate 1 export opened in Bambu Studio on the bed with painted colors and sliced with 3 filaments.
- Benchmark your own files: `REAL_MODELS=path/to/a.3mf SCALE=2 npx vitest run tests/real.bench.test.ts`

## Next up

- Curved and outline cuts, and learned part detection for organic models
- Hollowing, wall-thickness check, articulated joints, text/logo emboss
- Desktop app (Tauri) with send-to-slicer
