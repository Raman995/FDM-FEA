# FDM-FEA: layer-aware stress analysis for 3D-printed parts

FDM-FEA is a finite-element stress analysis tool for parts that will be **FDM / FFF 3D printed**. It runs
**inside Onshape as a panel in your Part Studio** (like the VEX parts library), and it also works as a
**standalone web page** where you open any STL. Everything runs in your browser, so it is free to host:
the app is static files on GitHub Pages, and a tiny free Cloudflare Worker handles Onshape sign-in.

Live app: **https://raman995.github.io/FDM-FEA/**

Ordinary FEA treats a part as one uniform, continuous solid. A printed part isn't like that. It's
built from bonded layers. The bond between layers (layer adhesion) is often only **30–60%** as strong as
the extruded plastic itself, the part is less stiff across the layers than along them, and the
inside is mostly infill with only a few solid walls around it. FDM-FEA models all of this:

* **Transversely isotropic material** in the print's *build frame*: different stiffness and strength
  along the layers (XY) and across them (Z).
* **Build direction and print tilt**: choose which part axis points up off the bed (±X/±Y/±Z or any vector),
  and optionally lean the part over by 15°, 30°, 45°, 60° or any angle about a horizontal axis. The part stays where
  it is in Onshape and the layer lines drawn on it turn to match. The mesh is generated in the (tilted) build frame,
  so element layers line up with print layers and the stresses across the layers (peel σz, interlayer shear τz)
  come out directly.
* **Layer height & line width** change the interlayer bond strength. **Adhesion quality** covers nozzle
  temperature, cooling, enclosure and wet filament.
* **Walls, top/bottom skins, infill % and pattern**: each element gets an effective stiffness and strength
  from how much of it is solid shell and how much is infill.
* **Loads at any angle**: force (push, pull or any direction, entered as a vector or as azimuth and
  elevation), pressure (+push / −suction), torque (twist), bending moment, bearing/pin load on holes,
  gravity/acceleration. All loads are applied together.
* **Fixtures**: fixed, slider (no motion normal to the face), fixed in selected axes, prescribed displacement.
* **Results**: colour contours on the deformed 3D model (safety factor, von Mises, interlayer peel σz,
  interlayer shear, delamination index, in-layer index, principal stresses, displacement, plus an
  "isotropic FEA" safety factor to compare against). Also a numeric summary with locations, an equilibrium
  check, a point probe, an **orientation study** that compares Z-up, X-up and Y-up builds, and JSON/CSV/PNG export.

![workflow](docs/workflow.png)

---

## 1. Quick start (no Onshape account needed)

Open **https://raman995.github.io/FDM-FEA/**, pick **Load a sample… → L-bracket** and click **Run analysis**.

* The L-bracket sample is bolted down by its foot and pushed sideways at the top. Printed upright (+Z up),
  the bending pulls the layers apart at the root of the upright leg, so the result says *layer separation*.
  Click **Compare orientations**: printing it on its side (Y up) roughly doubles the safety factor.
* To analyse your own part: **Open STL…** (set *STL units* if it was exported in inches).

Workflow: **1 Part → 2 Print settings → 3 Material → 4 Fixtures → 5 Loads → 6 Solve.**
To pick faces, click **Pick** on a fixture or load and then click faces in the 3D view. *Whole face* mode
follows curved faces such as holes and fillets. Click a face again to remove it.

To run it on your own computer instead: install Node.js 18+, then `npm start` and open http://localhost:3000.
`npm test` runs the solver verification suite (§5).

---

## 2. Run it inside Onshape (free)

How the pieces fit together:

```
Onshape Part Studio ── right panel (iframe) ──> GitHub Pages: index.html + solver (runs in your browser)
                                                    │  sign-in code, API calls
                                                    ▼
                                       Cloudflare Worker (free) ── holds the client secret ──> Onshape OAuth + REST API
```

Why the Worker? Onshape's token endpoint needs the OAuth **client secret**, which must never be put in a
public web page, and Onshape's API doesn't accept calls made directly from other websites' JavaScript (no
CORS). The Worker is about 100 lines (`worker/worker.js`), only relays a short list of **read-only** calls,
and only answers requests coming from your Pages site. Cloudflare's free plan allows 100,000 requests a day.

You'll do this once. It takes about 20 minutes. Field names in the two dashboards may be worded slightly
differently from what's written here.

### Step 1: GitHub Pages
1. In the repo, go to **Settings → Pages**. Under *Build and deployment*, choose **Deploy from a branch**,
   branch **main**, folder **/ (root)**, and click **Save**.
2. After a minute, **https://raman995.github.io/FDM-FEA/** should show the app (not this README). If you still
   see the README, do a hard refresh (Ctrl+F5).

### Step 2: Create the OAuth application in the Onshape Developer Portal
1. Go to **https://dev-portal.onshape.com**, sign in with your Onshape account, open **OAuth applications** and
   click **Create new OAuth application**.
2. Fill in:
   * **Name**: `FDM-FEA` (it must be unique across Onshape, so add something if it's taken).
   * **Primary format**: a unique ID such as `com.raman995.fdmfea`.
   * **Summary**: `Layer-aware stress analysis for 3D-printed parts`.
   * **Redirect URLs**: `https://raman995.github.io/FDM-FEA/oauth-callback.html` (exactly this).
   * **OAuth URL** / **Sign-in URL** (if asked): `https://raman995.github.io/FDM-FEA/`.
   * **Permissions**: tick **Application can read your profile information** and **Application can read your
     documents**. Nothing else is needed.
3. Click **Create application**. Copy the **Client ID** and the **Client secret** somewhere safe. The secret
   is shown **only once**. Never commit the secret to GitHub.

### Step 3: Create the Cloudflare Worker
1. Make a free account at **https://dash.cloudflare.com/sign-up**.
2. Go to **Workers & Pages → Create → Create Worker**. Name it `fdm-fea-auth`, then click **Deploy** (this deploys the
   "Hello World" starter).
3. Click **Edit code**, delete everything in `worker.js`, paste in the contents of
   [`worker/worker.js`](worker/worker.js) from this repo, and click **Deploy**.
4. Go back to the Worker, open **Settings → Variables and Secrets** and add:
   | Name | Type | Value |
   |---|---|---|
   | `ONSHAPE_CLIENT_ID` | Text | your Client ID |
   | `ONSHAPE_CLIENT_SECRET` | **Secret** | your Client secret |
   | `ALLOWED_ORIGIN` | Text | `https://raman995.github.io` (no trailing slash, no `/FDM-FEA`) |
   Then click **Deploy**.
5. Copy the Worker's URL (something like `https://fdm-fea-auth.<your-subdomain>.workers.dev`) and open it in a
   browser. It should show `{"ok":true, … "configured":true …}`.

(Alternatively, connect the Worker to this GitHub repo under **Settings → Builds**. The repo's `wrangler.jsonc` deploys
only `worker/worker.js` and keeps the variables you set in the dashboard. From the command line, `npx wrangler deploy`
in the repo root does the same.)

### Step 4: Point the app at your app and Worker
Edit [`config.js`](config.js) in the repo root (the GitHub web editor is fine) and fill in the two public values:

```js
clientId: 'YOUR_CLIENT_ID',
workerUrl: 'https://fdm-fea-auth.<your-subdomain>.workers.dev',
```

Commit to **main**. Pages redeploys within a minute or two.

### Step 5: Add the extension (the panel in your Part Studio)
1. In the Developer Portal, open your OAuth application, go to the **Extensions** tab and click **Add extension**.
2. Fill in:
   * **Name**: `FDM-FEA stress analysis`.
   * **Location**: **Element right panel**.
   * **Context**: **Selected Part Studio** (shown as *Part Studio*).
   * **Action URL**:
     ```
     https://raman995.github.io/FDM-FEA/?documentId={$documentId}&workspaceOrVersion={$workspaceOrVersion}&workspaceOrVersionId={$workspaceOrVersionId}&elementId={$elementId}
     ```
   * **Icon**: upload [`docs/icon.png`](docs/icon.png) (or [`docs/icon.svg`](docs/icon.svg)).
3. Save.

Optional: you can add a second extension with **Location: Element tab** and Action URL
`https://raman995.github.io/FDM-FEA/` to get a full-width tab (*+ → Add application*). The right panel is narrow,
so the tab is more comfortable for big models. Onshape adds the document IDs to the URL by itself.

### Step 6: Make it available to your own account
Onshape only shows extensions from apps you're subscribed to.
1. In the Developer Portal, open **Store entries → Create new store entry** and select your OAuth application.
2. Give it a name, a short description and the icon, set **Pricing** to **Free**, and leave it **private** so only
   you (and anyone you invite) can see it. Don't submit it for public review yet. Save.
3. Open the store entry's App Store page (there's a link on the store entry; you can also search for it in
   the Onshape App Store while signed in) and click **Subscribe** / **Get**. Grant the permissions when asked.

### Step 7: Use it
Open any Part Studio and click the FDM-FEA icon in the right-hand panel strip. That's it. The panel connects to
Onshape on its own (you already granted access when you subscribed) and remembers the connection for next time.

* **Part**: select a part in Onshape's graphics area or parts list and it loads in the panel automatically (the first
  part loads when the panel opens). The **Part** list is still there as a fallback. Click **Reload part from Onshape**
  after you edit the part. If the part has an Onshape material assigned (PLA, PETG, ABS, ASA, Nylon, PC, TPU), the
  matching filament is selected for you.
* **Fixtures and loads**: add one (it starts in pick mode), then select its faces in Onshape's graphics area. The item
  follows your Onshape selection until you click **Done**.
* **Results**: after **Run analysis**, the weakest face is highlighted in Onshape, and **Show weakest spot in Onshape** /
  **Show worst layer peel in Onshape** highlight them again. The colour stress plot appears in the panel's own 3D
  preview, because Onshape doesn't let extensions colour its graphics area (extensions can only highlight existing
  faces and read the selection). For a bigger plot, add the optional Element tab extension from Step 5.

If the automatic connection ever fails, the panel shows **Sign in to Onshape** and **Sign in (pop-up)** buttons instead.
Picking faces in Onshape and highlighting results need Worker version 3 (see Troubleshooting). With an older Worker,
the panel falls back to picking faces in its own 3D preview.

If the automatic connection ever fails, the panel shows **Sign in to Onshape** and **Sign in (pop-up)** buttons instead.

**Troubleshooting**
* *"Failed to fetch"* or *"Could not reach the sign-in Worker"*: open your Worker URL in a new tab. It should show
  `{"ok":true,"version":3,…,"configured":true,"allowedOrigins":["https://raman995.github.io"]}`. If it shows "Hello World",
  an older version without `"version":3`, or an error page, paste the latest `worker/worker.js` into the Worker again and click **Deploy**.
* *"no OAuth client ID / worker URL in config.js"*: Step 4 isn't live yet. Wait for Pages to redeploy and refresh.
* *"Origin not allowed"*: `ALLOWED_ORIGIN` must be exactly `https://raman995.github.io`.
* *Sign-in fails with `invalid_grant` or a redirect error*: the Redirect URL in Step 2 must match
  `https://raman995.github.io/FDM-FEA/oauth-callback.html` exactly, including the capital letters in `FDM-FEA`.
* *Selecting a part in Onshape doesn't load it*: open **Onshape connection details** at the top of the panel. It shows
  the document IDs the panel received and the last message from Onshape. If the IDs are missing, check the Action URL
  in Step 5. If no SELECTION message ever arrives, send a screenshot of that box with your bug report.
* *Onshape 403*: the OAuth app needs the "read your documents" permission, and you must re-subscribe after
  changing permissions.
* Sign-in is remembered in this browser. **Sign out of Onshape** in the panel clears it.

To share it publicly later, submit the store entry for Onshape's review. Everyone would then use your Worker,
which is still within the free plan for normal use.

---

## 3. How the analysis works

### 3.1 Mesh: voxel hexahedra aligned with the layers
The STL is rotated so that the chosen build direction becomes +Z (the build frame). It is then voxelised with
cubic 8-node hexahedra (ray casting with a winding number, so overlapping bodies are fine), and only the
largest connected body is kept. The element size comes from the chosen mesh density (about 8k to 150k elements).

The elements use **Wilson–Taylor incompatible modes**, condensed out at element level. This removes the
shear locking of plain bricks, so bending is accurate with only 2–3 elements through a wall (see the cantilever check
in §5). Every element is the same cube, so the whole mesh shares a single 24×24 stiffness matrix scaled per
element. The system is solved matrix-free with conjugate gradients in a Web Worker, preconditioned by
**geometric multigrid**:

* Each coarser level merges 2×2×2 cells. Its element matrices are Galerkin products PᵀKP of the children with
  trilinear interpolation, so infill/shell stiffness differences, partly filled cells, fixed faces and sliders
  are carried down exactly. Identical coarse cells (uniform infill) share one matrix, so interiors cost almost nothing.
* Chebyshev smoothing (degree 2) on each level, and a dense Cholesky solve on the coarsest (≤ 800 unknowns).
* Typically 10–25 iterations whatever the mesh size, instead of hundreds to thousands with plain Jacobi:
  about 9–11× faster on 40k–60k element parts on the CPU, more on finer meshes.

**GPU (WebGPU).** When the browser supports WebGPU (current Chrome and Edge; Safari and Firefox are adding it),
the same multigrid-preconditioned CG runs on the graphics card in single precision. Matrix-vector products are
node-centric gathers over each node's elements, so no floating-point atomics are needed. The CPU keeps the solution
in double precision and refines it: it computes the true residual, the GPU solves for a correction, and so on until the
residual is below 10⁻⁷. The result is the same as the CPU answer to about 10⁻⁷. If WebGPU is missing, fails, or is only
a software emulation, the CPU solver runs instead (the summary's *Solver* row says which one ran). Turn it off with
**Use the graphics card** in step 6. To compare both on your machine, open `test/gpu-check.html`
(https://raman995.github.io/FDM-FEA/test/gpu-check.html).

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

**Walls, skins and infill.** For each element FDM-FEA computes the in-layer distance to the outer surface (perimeter walls,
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
| Multigrid vs plain Jacobi CG (infill, slider, angled load) | identical to 0.01% | same linear system |

Reactions balance the applied loads to machine precision in every run. The *Applied load* and *Reaction* rows in the
results table let you check this for your own models.

---

## 6. Project layout

```
index.html              the app (served by GitHub Pages from the repo root)
oauth-callback.html     OAuth redirect target: hands the sign-in code to the app
config.js               public settings: OAuth client ID and Worker URL
css/style.css
js/main.js              UI logic, loads/fixtures editor, results display, export
js/viewer.js            Three.js viewer, picking, layer-line shader, glyphs, markers
js/model.js             STL welding/adjacency, face flood-select, result interpolation
js/onshape.js           Onshape extension: document context, part list, STL export
js/auth.js              browser OAuth (authorization code, tokens refreshed through the Worker)
js/fea/                 solver (pure ES modules, run in a Web Worker or in Node)
  materials.js          material database, print-setting model, stiffness matrix
  geometry.js           STL parsing, build-frame rotation, voxelisation, mesh + shell fractions
  hex8.js               incompatible-mode hexahedron, stress recovery operators
  loads.js              maps face selections to nodal forces / constraints
  solver.js             matrix-free PCG (CPU, and GPU with mixed-precision refinement), stress recovery, failure criteria
  multigrid.js          geometric multigrid hierarchy, Chebyshev smoother, V-cycle preconditioner
  gpu.js                WebGPU kernels: multigrid-preconditioned CG on the graphics card
  analyze.js            end-to-end pipeline
  worker.js             Web Worker wrapper (+ orientation study)
  shapes.js             primitive generators for samples/tests
samples/                sample STLs (regenerate with `npm run samples`)
worker/worker.js        Cloudflare Worker: OAuth token exchange + read-only Onshape API relay
worker/wrangler.toml    optional CLI deployment config for the Worker
server.js               optional local static server (`npm start`)
test/verify.mjs         analytical verification suite (`npm test`)
test/gpu-check.html     compares the GPU and CPU solvers in your browser
```

### Worker routes
* `GET /`: health check
* `POST /token` with `{code, redirect_uri}` or `{refresh_token}`: OAuth token exchange using the secret
* `GET /api/v6/...`: relays these read-only calls with the user's Bearer token: document elements, part list,
  part / Part Studio STL export, Part Studio body details and tessellated faces (face IDs for picking and
  highlighting in Onshape), session info
