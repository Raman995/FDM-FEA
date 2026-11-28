# 3DStress: layer-aware FEA for FDM 3D prints

3DStress is a finite-element stress analysis tool for parts that will be **FDM / FFF 3D printed**.
It runs as an **Onshape extension** (inside a Part Studio) or as a **standalone web app** (open any STL).

Ordinary FEA treats a part as one uniform, continuous solid. A printed part isn't like that. It's
built from bonded layers. The bond between layers (layer adhesion) is often only **30–60%** as strong as
the extruded plastic itself, the part is less stiff across the layers than along them, and the
inside is mostly infill with only a few solid walls around it. 3DStress models all of this:

* **Transversely isotropic material** in the print's *build frame*: different stiffness and strength
  along the layers (XY) and across them (Z).
* **Build direction**: choose which part axis points up off the bed (±X/±Y/±Z or any vector). The mesh
  is generated *in the build frame*, so element layers line up with print layers and the stresses across the
  layers (peel σz, interlayer shear τz) come out directly.
* **Layer height & line width** change the interlayer bond strength. **Adhesion quality** covers
  nozzle temperature, cooling, enclosure and wet filament.
* **Walls, top/bottom skins, infill % and pattern**: each element gets an effective stiffness and strength
  from how much of it is solid shell and how much is infill.
* **Loads at any angle**: force (push, pull or any direction, entered as a vector or as azimuth and elevation), pressure
  (+push / −suction), torque (twist), bending moment, bearing/pin load on holes, gravity/acceleration.
  All loads are applied together.
* **Fixtures**: fixed, slider (no motion normal to the face), fixed in selected axes, prescribed displacement.
* **Results**: colour contours on the deformed 3D model (safety factor, von Mises, interlayer peel σz,
  interlayer shear, delamination index, in-layer index, principal stresses, displacement, plus an "isotropic
  FEA" safety factor to compare against). Also a numeric summary with locations, an equilibrium check, a point probe,
  an **orientation study** that compares Z-up, X-up and Y-up builds, and JSON/CSV/PNG export.

![workflow](docs/workflow.png)

---

## 1. Quick start (no Onshape account needed)

Requirements: **Node.js 18 or newer** (https://nodejs.org). There are no npm packages to install.

```bash
cd 3DStress
npm start            # same as: node server.js
```

Open http://localhost:3000. Pick **Load a sample… → L-bracket** and click **Run analysis**.

* The L-bracket sample is bolted down by its foot and pushed sideways at the top. Printed upright (+Z up),
  the bending pulls the layers apart at the root of the upright leg, so the result says *layer separation*.
  Click **Compare orientations**: printing it on its side (Y up) roughly doubles the safety factor.
* To analyse your own part: **Open STL…** (set *STL units* if it was exported in inches).

Workflow: **1 Part → 2 Print settings → 3 Material → 4 Fixtures → 5 Loads → 6 Solve.**
To pick faces, click **Pick** on a fixture or load and then click faces in the 3D view. *Whole face*
mode follows curved faces such as holes and fillets. Click a face again to remove it. Use the mouse to orbit,
pan and zoom.

Run the solver verification suite with `npm test` (see §5).

---

## 2. Onshape setup

The server proxies the Onshape REST API so your credentials never reach the browser. It exports the
chosen part as an STL (in mm) and loads it.

### Option A: API keys (personal use, quickest)

1. Go to https://dev-portal.onshape.com/keys and create an API key with *read* access.
2. Copy `.env.example` to `.env` and fill in `ONSHAPE_ACCESS_KEY` and `ONSHAPE_SECRET_KEY`.
3. Run `npm start`, open http://localhost:3000, paste a Part Studio URL
   (`https://cad.onshape.com/documents/…/w/…/e/…`) and click **Load from URL**. Then choose the part.

### Option B: run inside Onshape as an extension (OAuth)

Onshape only embeds **HTTPS** pages, so the app has to be served over HTTPS:

* **Local development**: create a trusted certificate with [mkcert](https://github.com/FiloSottile/mkcert):
  `mkcert -install` then `mkcert localhost`. Set `SSL_CERT=localhost.pem` and `SSL_KEY=localhost-key.pem` in `.env`.
  The app is then served at `https://localhost:3000`.
* **Shared use**: deploy the folder to any Node host (Render, Fly.io, Railway, a VPS…) behind HTTPS.
  Alternatively, run it locally behind a tunnel such as `cloudflared` or `ngrok`.

Then register the app:

1. Go to https://dev-portal.onshape.com, then **OAuth applications → Create new OAuth application**.
   * Redirect URL: `https://localhost:3000/oauth/callback` (or your deployed host + `/oauth/callback`).
   * Permissions: *Application can read your documents* (that is all it needs).
   * Put the client ID and secret into `.env` as `ONSHAPE_CLIENT_ID` and `ONSHAPE_CLIENT_SECRET`, and set
     `ONSHAPE_REDIRECT_URI` to exactly the same redirect URL.
2. In that OAuth application, open the **Extensions** tab and **Add extension**:
   * Location: **Element right panel**, context: **Selected part studio** (or use an *Element tab* if you
     want a full-width view, which is more comfortable).
   * Action URL:
     ```
     https://localhost:3000/?documentId={$documentId}&workspaceOrVersion={$workspaceOrVersion}&workspaceOrVersionId={$workspaceOrVersionId}&elementId={$elementId}
     ```
   * Upload any icon.
3. Create a (private) **Store entry** for the app and **subscribe** to it from the Onshape App Store.
   Onshape only shows extensions from apps you are subscribed to.
4. Open a Part Studio and open the 3DStress panel. Click **Sign in to Onshape** (a pop-up appears once),
   choose the Part Studio and the part, and click **Load part from Onshape**. If the part has an Onshape material assigned
   (PLA, PETG, ABS, ASA, Nylon, PC, TPU), 3DStress selects the matching filament automatically.

Notes:
* OAuth sessions are kept in server memory, so you need to sign in again after a server restart.
* For Enterprise or regional stacks, set `ONSHAPE_API_URL` and `ONSHAPE_OAUTH_URL` in `.env`.
* The app uses Three.js from the unpkg CDN, so the browser needs internet access.

---

## 3. How the analysis works

### 3.1 Mesh: voxel hexahedra aligned with the layers
The STL is rotated so that the chosen build direction becomes +Z (the build frame). It is then voxelised with
cubic 8-node hexahedra (ray casting with a winding number, so overlapping bodies are fine), and only the
largest connected body is kept. The element size comes from the chosen mesh density (about 8k to 150k elements).

The elements use **Wilson–Taylor incompatible modes**, condensed out at element level. This removes the
shear locking of plain bricks, so bending is accurate with only 2–3 elements through a wall (see the cantilever check
in §5). Every element is the same cube, so the whole mesh shares a single 24×24 stiffness matrix scaled per
element. The system is solved matrix-free with Jacobi-preconditioned conjugate gradients in a Web Worker.

Stresses are recovered at element corners (including the incompatible modes) and averaged at nodes. For the
smooth CAD-surface display they are interpolated trilinearly onto a refined copy of the STL. Tick **FE mesh** in the results panel to
see the actual voxel mesh.

### 3.2 Material: transversely isotropic, set by the print settings
In the build frame (z = across layers) the compliance is

```
S = [ 1/Exy    -νxy/Exy  -νzx/Ez   0      0      0
     -νxy/Exy   1/Exy    -νzx/Ez   0      0      0
     -νzx/Ez   -νzx/Ez    1/Ez     0      0      0
      0          0         0      1/Gxz   0      0
      0          0         0       0     1/Gxz   0
      0          0         0       0      0   2(1+νxy)/Exy ]
```

The filament presets (PLA, PLA+, PETG, ABS, ASA, PC, Nylon, PLA-CF, PETG-CF, PA-CF, TPU) give values for **100%
dense extrusion at 0.2 mm layers, 0.45 mm lines, ±45° raster**. They are representative literature and datasheet
numbers. Every value can be edited, which switches the material to *Custom*.

**Layer height effect.** The interlayer weld width and re-heating depend on the ratio of layer height to line width,
`r = h/w`. The reference is r₀ = 0.2/0.45:

```
f_layer = (r₀ / r)^β · q          (clamped 0.35 … 1.25; extra penalty when r > 0.75)
Zt, Sz  ×= f_layer                (layer adhesion and interlayer shear strength)
Zc      ×= f_layer^0.3
Ez, Gxz ×= (r₀ / r)^(0.4β) · q^0.3
```

β is set per material (0.2–0.3) and q is the *Layer adhesion* quality factor (0.7 poor to 1.25 annealed/tuned).
Thinner layers relative to the line width give stronger layer bonds, which matches published trends.

**Walls, skins and infill.** For each element 3DStress computes the in-layer distance to the outer surface (perimeter walls,
thickness = walls × line width) and the vertical distance to the surface (top/bottom skins, thickness =
layers × layer height). It then works out what fraction `f` of the element lies inside that solid shell. The rest is infill of density ρ:

```
stiffness factor = f + (1−f)·ρ^nE        strength factor = f + (1−f)·ρ^nS
```

The exponents (Gibson–Ashby style) depend on the pattern: grid 1.25/1.15, triangles 1.15/1.10, cubic
1.40/1.30, gyroid 1.60/1.40, honeycomb 1.30/1.20, lines 1.45/1.30.

### 3.3 Failure criteria
All criteria are evaluated in the build frame. σz is normal to the layers (peel when positive) and
τz = √(τxz² + τyz²) is shear between layers.

* **Layer-aware, mode based** (default). This is the minimum of:
  * **Delamination** (layer separation): `FI_L = (⟨σz⟩/Zt)² + (τz/Sz)² (+ (σz/Zc)² when σz < 0)`
  * **In-layer fracture** (the extrusions themselves break): `FI_B = (σ_vm / X)²`, where X = Xt or Xc depending
    on whether the dominant principal stress is tension or compression.
  * Safety factor `SF = 1/√max(FI_L, FI_B)`. The verdict names the governing mode.
* **Tsai-Hill (transversely isotropic)**. This is Hill's quadratic criterion with sign-dependent strengths
  (Xt/Xc, Zt/Zc) and interlayer shear Sz. It is applied to the in-plane principal stresses so that it does not depend on
  the raster angle.
* **Isotropic comparison**. `Xt/σ_vm` is what a conventional FEA with bulk properties would report. The
  verdict tells you how optimistic that would have been.

The verdict uses the minimum SF **away from fixture nodes**. Fully rigid fixtures on sharp edges create
artificial stress singularities. The value at the fixture is still listed in the table.

---

## 4. Limitations and good practice

* **Linear static analysis**: small deformations, linear-elastic material, no contact, no buckling, no creep or
  fatigue, and no thermal or residual (warping) stresses. If displacements exceed about 10% of the part size, the app warns you.
  TPU and other flexible filaments are only roughly approximated.
* **Raster direction inside a layer** is treated as quasi-isotropic (alternating ±45°). Parts with all perimeters running in one
  direction can be stiffer and stronger along it.
* **Voxel geometry**: curved surfaces become staircases at the element size, and features thinner than about 2 elements are
  under-resolved. If the mesh volume differs from the CAD volume by more than 15%, the app warns you. Refine the mesh for thin walls and
  for converged peak stresses. Use the probe and the values *away from fixtures* rather than single-node peaks.
* **Material data varies ±20% or more** between brands, colours, printers and settings. For critical parts,
  print and pull-test bars in XY and Z orientations, then enter your own Xt, Zt and moduli. Use a design SF of
  at least 2 for static loads and more for impact, fatigue or long-term loads.
* Units: millimetres, newtons, MPa (N/mm²), N·mm. 1 N·m = 1000 N·mm. 1 MPa ≈ 145 psi.

---

## 5. Verification (`npm test`)

| Check | Result | Closed form |
|---|---|---|
| Cantilever 100×10×10 mm, 100 N tip load: tip deflection | 19.98 mm | 20.16 mm (Timoshenko), −0.9% |
| Same beam: bending stress at mid-span | 30.01 MPa | 30.00 MPa |
| Bar in tension printed upright (load across layers): SF | 2.80 | Zt/σ = 28/10 |
| Same bar printed flat (load along layers): SF | 5.50 | Xt/σ = 55/10 |
| Ø10 shaft in torsion, shear at r = 4.75 mm | 4.73 MPa | 4.84 MPa (voxelised circle), −2.3% |
| Self-weight reaction of a 20 mm PLA cube | 0.0973 N | ρ·V·g |

Reactions balance the applied loads to machine precision in every run. The *Applied load* and *Reaction* rows in the
results table let you check this for your own models.

---

## 6. Project layout

```
server.js               zero-dependency Node server: static files, Onshape OAuth + API-key proxy, STL export
.env.example            configuration template
public/index.html       UI
public/css/style.css
public/js/main.js       UI logic, loads/fixtures editor, results display, export
public/js/viewer.js     Three.js viewer, picking, layer-line shader, glyphs, markers
public/js/model.js      STL welding/adjacency, face flood-select, result interpolation
public/js/onshape.js    Onshape client (talks to the server's /api/onshape/* routes)
public/js/fea/          solver (pure ES modules, run in a Web Worker or in Node)
  materials.js          material database, print-setting model, stiffness matrix
  geometry.js           STL parsing, build-frame rotation, voxelisation, mesh + shell fractions
  hex8.js               incompatible-mode hexahedron, stress recovery operators
  loads.js              maps face selections to nodal forces / constraints
  solver.js             matrix-free PCG, stress recovery, failure criteria, summary
  analyze.js            end-to-end pipeline
  worker.js             Web Worker wrapper (+ orientation study)
  shapes.js             primitive generators for samples/tests
public/samples/         sample STLs (regenerate with `npm run samples`)
test/verify.mjs         analytical verification suite
```

### API routes (server)
* `GET /api/config`: auth mode and sign-in state
* `GET /api/onshape/elements?documentId&wvm&wvmid`: Part Studios in the document
* `GET /api/onshape/parts?documentId&wvm&wvmid&elementId`: parts in a Part Studio
* `GET /api/onshape/stl?documentId&wvm&wvmid&elementId[&partId]`: binary STL in mm
* `GET /oauth/login`, `GET /oauth/callback`: OAuth2 authorization-code flow (pop-up)
