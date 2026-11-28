// Material database and layer-aware material model for FDM prints.
//
// Coordinate convention (BUILD FRAME): x,y lie in the print-bed plane (in the layer),
// z is the build direction (normal to the layers).
//
// All stiffness/strength values are for 100% dense extrusion (solid walls / 100% infill)
// printed at the reference condition: 0.2 mm layers, 0.4 mm nozzle, +/-45 deg raster,
// well-dried filament, typical temperatures. Values are representative literature /
// datasheet numbers (MPa, density g/cm^3). Real prints vary +/-20%: calibrate with
// your own coupons for critical parts (see README).
//
//   Exy  in-plane Young's modulus           Ez   modulus normal to the layers
//   nuxy in-plane Poisson ratio             nuzx Poisson ratio (in-plane contraction from z load)
//   Gxz  interlayer shear modulus
//   Xt/Xc in-plane tensile/compressive strength
//   Zt   interlayer tensile strength (layer adhesion)   Zc compressive strength along z
//   Sz   interlayer shear strength (layers sliding over each other)
export const MATERIALS = {
  PLA:     { label: 'PLA',               Exy: 3300, Ez: 2900, nuxy: 0.35, nuzx: 0.33, Gxz: 1150, Xt: 55, Xc: 70, Zt: 28, Zc: 65, Sz: 20, density: 1.24, beta: 0.25 },
  PLAplus: { label: 'PLA+ / Tough PLA',  Exy: 2900, Ez: 2600, nuxy: 0.35, nuzx: 0.33, Gxz: 1000, Xt: 50, Xc: 65, Zt: 30, Zc: 60, Sz: 21, density: 1.23, beta: 0.25 },
  PETG:    { label: 'PETG',              Exy: 2100, Ez: 1900, nuxy: 0.38, nuzx: 0.36, Gxz: 720,  Xt: 47, Xc: 55, Zt: 30, Zc: 50, Sz: 22, density: 1.27, beta: 0.20 },
  ABS:     { label: 'ABS',               Exy: 2200, Ez: 1850, nuxy: 0.36, nuzx: 0.34, Gxz: 750,  Xt: 38, Xc: 50, Zt: 18, Zc: 45, Sz: 14, density: 1.04, beta: 0.30 },
  ASA:     { label: 'ASA',               Exy: 2100, Ez: 1800, nuxy: 0.36, nuzx: 0.34, Gxz: 720,  Xt: 40, Xc: 52, Zt: 20, Zc: 47, Sz: 15, density: 1.07, beta: 0.30 },
  PC:      { label: 'Polycarbonate',     Exy: 2300, Ez: 2050, nuxy: 0.37, nuzx: 0.35, Gxz: 800,  Xt: 60, Xc: 75, Zt: 32, Zc: 70, Sz: 23, density: 1.20, beta: 0.25 },
  PA:      { label: 'Nylon (PA6/PA12)',  Exy: 1600, Ez: 1300, nuxy: 0.39, nuzx: 0.37, Gxz: 520,  Xt: 48, Xc: 45, Zt: 28, Zc: 40, Sz: 20, density: 1.10, beta: 0.20 },
  PLACF:   { label: 'PLA-CF',            Exy: 5000, Ez: 2900, nuxy: 0.33, nuzx: 0.30, Gxz: 1050, Xt: 50, Xc: 70, Zt: 18, Zc: 60, Sz: 14, density: 1.29, beta: 0.30 },
  PETGCF:  { label: 'PETG-CF',           Exy: 4300, Ez: 2200, nuxy: 0.35, nuzx: 0.32, Gxz: 820,  Xt: 45, Xc: 55, Zt: 20, Zc: 50, Sz: 15, density: 1.30, beta: 0.25 },
  PACF:    { label: 'Nylon-CF (PA-CF)',  Exy: 6000, Ez: 2500, nuxy: 0.35, nuzx: 0.32, Gxz: 950,  Xt: 70, Xc: 70, Zt: 30, Zc: 60, Sz: 20, density: 1.15, beta: 0.25 },
  TPU:     { label: 'TPU 95A (linear approx.)', Exy: 26, Ez: 22, nuxy: 0.45, nuzx: 0.45, Gxz: 8, Xt: 25, Xc: 25, Zt: 15, Zc: 25, Sz: 10, density: 1.21, beta: 0.20,
             warning: 'TPU is hyperelastic; linear FEA is only indicative for small strains.' },
};

// Infill pattern scaling exponents (Gibson-Ashby style): property = solid * rho^n.
// nE for stiffness, nS for strength. Stretch-dominated patterns have exponents near 1,
// bending-dominated (gyroid, honeycomb in some directions) higher.
export const INFILL_PATTERNS = {
  grid:        { label: 'Grid',        nE: 1.25, nS: 1.15 },
  rectilinear: { label: 'Rectilinear / Lines', nE: 1.45, nS: 1.30 },
  triangles:   { label: 'Triangles',   nE: 1.15, nS: 1.10 },
  cubic:       { label: 'Cubic',       nE: 1.40, nS: 1.30 },
  gyroid:      { label: 'Gyroid',      nE: 1.60, nS: 1.40 },
  honeycomb:   { label: 'Honeycomb',   nE: 1.30, nS: 1.20 },
};

// Build the effective (print-condition adjusted) material from a base material and print settings.
// print: { layerHeight, lineWidth, adhesion (0.3..1.3 quality factor), infill (0..1), pattern,
//          walls, topBottomLayers }
export function effectiveMaterial(base, print) {
  const h = clamp(print.layerHeight || 0.2, 0.04, 1.0);
  const w = clamp(print.lineWidth || 0.45, 0.2, 2.0);
  const q = clamp(print.adhesion ?? 1.0, 0.2, 1.5);
  const beta = base.beta ?? 0.25;
  // Interlayer bond quality vs. layer-height-to-line-width ratio. Reference ratio is
  // 0.2/0.45 = 0.444. Thinner layers are squished more, giving a wider weld line and
  // more re-heating of the layer below -> stronger interlayer bond. Thick layers relative
  // to the line width give narrow welds and deep grooves (notches) -> weaker.
  const ratio = h / w;
  const refRatio = 0.2 / 0.45;
  let fLayer = Math.pow(refRatio / ratio, beta);
  if (ratio > 0.75) fLayer *= Math.max(0.4, 1 - 1.5 * (ratio - 0.75)); // over-thick layers: poor fusion
  fLayer = clamp(fLayer, 0.35, 1.25);
  const fStiffZ = clamp(Math.pow(refRatio / ratio, beta * 0.4), 0.7, 1.1);
  const m = {
    ...base,
    Ez: base.Ez * fStiffZ * Math.pow(q, 0.3),
    Gxz: base.Gxz * fStiffZ * Math.pow(q, 0.3),
    Zt: base.Zt * fLayer * q,
    Sz: base.Sz * fLayer * q,
    // Compression across layers is far less sensitive to bonding.
    Zc: base.Zc * Math.pow(fLayer * q, 0.3),
    layerFactor: fLayer * q,
  };
  const pat = INFILL_PATTERNS[print.pattern] || INFILL_PATTERNS.grid;
  m.infill = clamp(print.infill ?? 0.2, 0, 1);
  m.nE = pat.nE; m.nS = pat.nS;
  m.wallThickness = Math.max(0, (print.walls ?? 2) * w);
  m.skinThickness = Math.max(0, (print.topBottomLayers ?? 4) * h);
  m.layerHeight = h; m.lineWidth = w;
  return m;
}

// 6x6 stiffness matrix of a transversely isotropic solid (isotropic in x-y, axis z).
// Voigt order: [xx, yy, zz, yz, xz, xy], engineering shear strains.
export function stiffnessMatrix(m) {
  const Ep = m.Exy, Ez = m.Ez, nup = m.nuxy, nuzp = m.nuzx, Gz = m.Gxz;
  const Gp = Ep / (2 * (1 + nup));
  const S = new Float64Array(36);
  S[0] = 1 / Ep;      S[1] = -nup / Ep;  S[2] = -nuzp / Ez;
  S[6] = -nup / Ep;   S[7] = 1 / Ep;     S[8] = -nuzp / Ez;
  S[12] = -nuzp / Ez; S[13] = -nuzp / Ez; S[14] = 1 / Ez;
  S[21] = 1 / Gz; S[28] = 1 / Gz; S[35] = 1 / Gp;
  const C = invert(S, 6);
  if (!C) throw new Error('Material compliance matrix is not invertible - check Poisson ratios.');
  // Positive definiteness check (thermodynamic admissibility).
  if (1 - nup - 2 * nuzp * nuzp * Ep / Ez <= 0) throw new Error('Poisson ratios are not physically admissible for these moduli.');
  return C;
}

export function invert(A, n) {
  const M = new Float64Array(n * 2 * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) M[i * 2 * n + j] = A[i * n + j];
    M[i * 2 * n + n + i] = 1;
  }
  for (let c = 0; c < n; c++) {
    let p = c, best = Math.abs(M[c * 2 * n + c]);
    for (let r = c + 1; r < n; r++) { const v = Math.abs(M[r * 2 * n + c]); if (v > best) { best = v; p = r; } }
    if (best < 1e-300) return null;
    if (p !== c) for (let j = 0; j < 2 * n; j++) { const t = M[c * 2 * n + j]; M[c * 2 * n + j] = M[p * 2 * n + j]; M[p * 2 * n + j] = t; }
    const d = 1 / M[c * 2 * n + c];
    for (let j = 0; j < 2 * n; j++) M[c * 2 * n + j] *= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r * 2 * n + c];
      if (f === 0) continue;
      for (let j = 0; j < 2 * n; j++) M[r * 2 * n + j] -= f * M[c * 2 * n + j];
    }
  }
  const out = new Float64Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) out[i * n + j] = M[i * 2 * n + n + j];
  return out;
}

export function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
