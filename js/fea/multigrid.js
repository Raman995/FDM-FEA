// Geometric multigrid for the voxel hex8 mesh, used as the preconditioner of the conjugate
// gradient solver (MG-PCG). Each coarse level merges 2x2x2 cells. Coarse element matrices are
// Galerkin products P^T K P of their children with trilinear interpolation P, so varying infill
// stiffness, partially filled cells, fixed DOFs and slider (penalty) supports are all carried
// down exactly. Smoother: Chebyshev polynomial in D^-1 A. Coarsest level: dense Cholesky.
//
// Level 0 uses the fine operator (shared K0 scaled per element, plus penalties and fixed DOFs).
// Coarse levels store their element matrices in a Float32 pool: matrices that are identical
// (fully filled cells with uniform material) are shared, so interior regions cost almost nothing.

const CORNERS = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];

// W[o][n*8+m]: weight of coarse corner m for fine node n of the child in octant o.
const W = (() => {
  const w1 = (t, e) => (t === 1 ? 0.5 : t === 2 * e ? 1 : 0);
  const out = [];
  for (let o = 0; o < 8; o++) {
    const [a, b, c] = CORNERS[o];
    const w = new Float64Array(64);
    for (let n = 0; n < 8; n++) {
      const t = [a + CORNERS[n][0], b + CORNERS[n][1], c + CORNERS[n][2]];
      for (let m = 0; m < 8; m++) w[n * 8 + m] = w1(t[0], CORNERS[m][0]) * w1(t[1], CORNERS[m][1]) * w1(t[2], CORNERS[m][2]);
    }
    out.push(w);
  }
  return out;
})();

// out += s * (W_o ⊗ I3)^T K (W_o ⊗ I3); K is 24x24 (any array type, offset ko).
const tmp24 = new Float64Array(576);
function addGalerkin(out, K, ko, s, w) {
  // T = K (W ⊗ I3): T[i][3m+c] = sum_n K[i][3n+c] w[n][m]
  tmp24.fill(0);
  for (let i = 0; i < 24; i++) {
    const r = ko + i * 24;
    for (let n = 0; n < 8; n++) {
      const k0 = K[r + 3 * n], k1 = K[r + 3 * n + 1], k2 = K[r + 3 * n + 2];
      if (k0 === 0 && k1 === 0 && k2 === 0) continue;
      for (let m = 0; m < 8; m++) {
        const wm = w[n * 8 + m]; if (wm === 0) continue;
        const t = i * 24 + 3 * m;
        tmp24[t] += k0 * wm; tmp24[t + 1] += k1 * wm; tmp24[t + 2] += k2 * wm;
      }
    }
  }
  // out[3m+c][j] += s * sum_n w[n][m] T[3n+c][j]
  for (let n = 0; n < 8; n++) for (let m = 0; m < 8; m++) {
    const wm = w[n * 8 + m] * s; if (wm === 0) continue;
    for (let c = 0; c < 3; c++) {
      const src = (3 * n + c) * 24, dst = (3 * m + c) * 24;
      for (let j = 0; j < 24; j++) out[dst + j] += wm * tmp24[src + j];
    }
  }
}

// Element-by-element matvec for a level: y = sum_e sc[e] * M[off[e]] * x_e
function levelMatvec(L, x, y) {
  y.fill(0);
  const { ne, conn, off, sc, pool } = L;
  const ue = L.ue;
  for (let e = 0; e < ne; e++) {
    const o = e * 8, s = sc[e], base = off[e];
    for (let n = 0; n < 8; n++) { const d = 3 * conn[o + n]; ue[3 * n] = x[d]; ue[3 * n + 1] = x[d + 1]; ue[3 * n + 2] = x[d + 2]; }
    for (let i = 0; i < 24; i++) {
      let sum = 0; const r = base + i * 24;
      for (let j = 0; j < 24; j++) sum += pool[r + j] * ue[j];
      y[3 * conn[o + (i / 3 | 0)] + (i % 3)] += s * sum;
    }
  }
}

// Build the next coarser level from level F. childMat(f, out) adds child f's (possibly modified)
// 24x24 matrix into out (Float64Array(576)) when F.special[f] is set.
function coarsen(F, childMat) {
  const nx = Math.ceil(F.nx / 2), ny = Math.ceil(F.ny / 2), nz = Math.ceil(F.nz / 2);
  const cellOf = new Int32Array(nx * ny * nz).fill(-1);
  const children = []; // per coarse element: 8 fine element ids (-1 = empty)
  let ne = 0;
  for (let f = 0; f < F.ne; f++) {
    const c = F.cell[f], i = c % F.nx, j = ((c / F.nx) | 0) % F.ny, k = (c / (F.nx * F.ny)) | 0;
    const C = (i >> 1) + nx * ((j >> 1) + ny * (k >> 1));
    let e = cellOf[C];
    if (e < 0) { e = cellOf[C] = ne++; children.push(new Int32Array(8).fill(-1)); }
    children[e][(i & 1) + 2 * (j & 1) + 4 * (k & 1)] = f;
  }
  const cell = new Int32Array(ne);
  for (let C = 0; C < cellOf.length; C++) if (cellOf[C] >= 0) cell[cellOf[C]] = C;
  // nodes
  const NX = nx + 1, NY = ny + 1;
  const nodeId = new Int32Array(NX * NY * (nz + 1)).fill(-1);
  const conn = new Int32Array(ne * 8);
  let nn = 0;
  for (let e = 0; e < ne; e++) {
    const C = cell[e], i = C % nx, j = ((C / nx) | 0) % ny, k = (C / (nx * ny)) | 0;
    for (let n = 0; n < 8; n++) {
      const g = (i + CORNERS[n][0]) + NX * ((j + CORNERS[n][1]) + NY * (k + CORNERS[n][2]));
      if (nodeId[g] < 0) nodeId[g] = nn++;
      conn[e * 8 + n] = nodeId[g];
    }
  }
  const nodeGrid = new Int32Array(nn * 3);
  for (let g = 0; g < nodeId.length; g++) {
    const id = nodeId[g]; if (id < 0) continue;
    nodeGrid[3 * id] = g % NX; nodeGrid[3 * id + 1] = ((g / NX) | 0) % NY; nodeGrid[3 * id + 2] = (g / (NX * NY)) | 0;
  }
  // element matrices: shared when all 8 children are present, plain and share one matrix and scale
  const sharedKey = new Map();
  const blocks = []; // Float64Array(576) per distinct matrix
  const off = new Int32Array(ne), sc = new Float64Array(ne);
  const special = new Uint8Array(ne);
  const acc = new Float64Array(576);
  for (let e = 0; e < ne; e++) {
    const ch = children[e];
    let uniform = true;
    for (let o = 0; o < 8; o++) {
      const f = ch[o];
      if (f < 0 || F.special[f] || F.off[f] !== F.off[ch[0]] || F.sc[f] !== F.sc[ch[0]]) { uniform = false; break; }
    }
    if (uniform) {
      const key = F.off[ch[0]];
      let idx = sharedKey.get(key);
      if (idx === undefined) {
        const m = new Float64Array(576);
        for (let o = 0; o < 8; o++) addGalerkin(m, F.pool, key, 1, W[o]);
        idx = blocks.length; blocks.push(m); sharedKey.set(key, idx);
      }
      off[e] = idx; sc[e] = F.sc[ch[0]];
    } else {
      acc.fill(0);
      for (let o = 0; o < 8; o++) {
        const f = ch[o]; if (f < 0) continue;
        if (F.special[f]) { const m = new Float64Array(576); childMat(f, m); addGalerkin(acc, m, 0, 1, W[o]); }
        else addGalerkin(acc, F.pool, F.off[f], F.sc[f], W[o]);
      }
      off[e] = blocks.length; blocks.push(Float64Array.from(acc)); sc[e] = 1;
      special[e] = 0;
    }
  }
  const pool = new Float32Array(blocks.length * 576);
  blocks.forEach((b, i) => pool.set(b, i * 576));
  for (let e = 0; e < ne; e++) off[e] *= 576;
  // prolongation stencils of the fine nodes (CSR): fine node -> coarse nodes and weights
  const Pptr = new Int32Array(F.nn + 1), Pidx = [], Pw = [];
  for (let f = 0; f < F.nn; f++) {
    const gi = F.nodeGrid[3 * f], gj = F.nodeGrid[3 * f + 1], gk = F.nodeGrid[3 * f + 2];
    const dim = g => (g & 1 ? [[(g - 1) >> 1, 0.5], [(g + 1) >> 1, 0.5]] : [[g >> 1, 1]]);
    for (const [I, wi] of dim(gi)) for (const [J, wj] of dim(gj)) for (const [K, wk] of dim(gk)) {
      const id = nodeId[I + NX * (J + NY * K)];
      if (id < 0) throw new Error('multigrid: missing coarse node');
      Pidx.push(id); Pw.push(wi * wj * wk);
    }
    Pptr[f + 1] = Pidx.length;
  }
  return {
    nx, ny, nz, ne, nn, cell, conn, nodeGrid, off, sc, pool, special,
    P: { ptr: Pptr, idx: Int32Array.from(Pidx), w: Float64Array.from(Pw) },
    ue: new Float64Array(24), shared: sharedKey.size, explicit: blocks.length - sharedKey.size,
  };
}

function diagOf(L, extra) {
  const d = new Float64Array(3 * L.nn);
  for (let e = 0; e < L.ne; e++) for (let i = 0; i < 24; i++) d[3 * L.conn[e * 8 + (i / 3 | 0)] + (i % 3)] += L.sc[e] * L.pool[L.off[e] + i * 25];
  if (extra) extra(d);
  return d;
}

// Largest eigenvalue of D^-1 A (a few power iterations).
export function lambdaMax(n, apply, Dinv) {
  let v = new Float64Array(n), w = new Float64Array(n);
  let seed = 12345;
  for (let i = 0; i < n; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; v[i] = Dinv[i] ? seed / 0x7fffffff - 0.5 : 0; }
  let lam = 1;
  for (let it = 0; it < 15; it++) {
    let nv = 0; for (let i = 0; i < n; i++) nv += v[i] * v[i]; nv = Math.sqrt(nv) || 1;
    for (let i = 0; i < n; i++) v[i] /= nv;
    apply(v, w);
    let num = 0; for (let i = 0; i < n; i++) { w[i] *= Dinv[i]; num += v[i] * w[i]; }
    lam = num; [v, w] = [w, v];
  }
  return lam;
}

// Dense Cholesky of the coarsest level (DOFs with zero diagonal become identity rows).
function denseCholesky(L) {
  const n = 3 * L.nn, A = new Float64Array(n * n);
  for (let e = 0; e < L.ne; e++) {
    const o = e * 8, s = L.sc[e], base = L.off[e];
    for (let i = 0; i < 24; i++) {
      const gi = 3 * L.conn[o + (i / 3 | 0)] + (i % 3);
      for (let j = 0; j < 24; j++) A[gi * n + 3 * L.conn[o + (j / 3 | 0)] + (j % 3)] += s * L.pool[base + i * 24 + j];
    }
  }
  if (L.extraDense) L.extraDense(A, n);
  let amax = 0; for (let i = 0; i < n; i++) amax = Math.max(amax, A[i * n + i]);
  for (let i = 0; i < n; i++) if (!(A[i * n + i] > amax * 1e-12)) { for (let j = 0; j < n; j++) { A[i * n + j] = 0; A[j * n + i] = 0; } A[i * n + i] = 1; }
  for (let j = 0; j < n; j++) {
    let d = A[j * n + j];
    for (let k = 0; k < j; k++) d -= A[j * n + k] * A[j * n + k];
    if (!(d > amax * 1e-14)) d = amax * 1e-14; // guard against round-off
    const ljj = Math.sqrt(d); A[j * n + j] = ljj;
    for (let i = j + 1; i < n; i++) {
      let s = A[i * n + j];
      for (let k = 0; k < j; k++) s -= A[i * n + k] * A[j * n + k];
      A[i * n + j] = s / ljj;
    }
  }
  return { n, L: A };
}
function choleskySolve({ n, L }, b, x) {
  for (let i = 0; i < n; i++) { let s = b[i]; for (let k = 0; k < i; k++) s -= L[i * n + k] * x[k]; x[i] = s / L[i * n + i]; }
  for (let i = n - 1; i >= 0; i--) { let s = x[i]; for (let k = i + 1; k < n; k++) s -= L[k * n + i] * x[k]; x[i] = s / L[i * n + i]; }
}

// Build the hierarchy. fine: { mesh, K0, fixedDof, penalties, kpen, matvec(x,y) }.
export function buildMultigrid({ mesh, K0, fixedDof, penalties, kpen }, opts = {}) {
  const maxCoarse = opts.maxCoarseDofs ?? 800;
  const g = mesh.grid;
  // level 0 description (shares K0 for every element)
  const L0 = { nx: g.nx, ny: g.ny, nz: g.nz, ne: mesh.ne, nn: mesh.nn, cell: mesh.elemCell, conn: mesh.conn, nodeGrid: mesh.nodeGrid,
    off: new Int32Array(mesh.ne), sc: mesh.alphaE, pool: K0, special: new Uint8Array(mesh.ne), ue: new Float64Array(24) };
  // Elements touching fixed DOFs or penalty nodes get explicit (masked / augmented) matrices.
  const nodeElem = new Int32Array(mesh.nn).fill(-1), nodeLocal = new Int8Array(mesh.nn);
  for (let e = 0; e < mesh.ne; e++) for (let n = 0; n < 8; n++) { const id = mesh.conn[e * 8 + n]; if (nodeElem[id] < 0) { nodeElem[id] = e; nodeLocal[id] = n; } }
  const penAt = new Map(); // element -> [{local, n}]
  for (const p of penalties) { const e = nodeElem[p.node]; if (!penAt.has(e)) penAt.set(e, []); penAt.get(e).push({ l: nodeLocal[p.node], n: p.n }); }
  for (let e = 0; e < mesh.ne; e++) {
    if (penAt.has(e)) { L0.special[e] = 1; continue; }
    for (let n = 0; n < 8 && !L0.special[e]; n++) { const d = 3 * mesh.conn[e * 8 + n]; if (fixedDof[d] || fixedDof[d + 1] || fixedDof[d + 2]) L0.special[e] = 1; }
  }
  const childMat0 = (f, out) => {
    const a = mesh.alphaE[f];
    for (let i = 0; i < 576; i++) out[i] = a * K0[i];
    for (const { l, n } of penAt.get(f) || []) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) out[(3 * l + r) * 24 + 3 * l + c] += kpen * n[r] * n[c];
    for (let i = 0; i < 24; i++) if (fixedDof[3 * mesh.conn[f * 8 + (i / 3 | 0)] + (i % 3)]) for (let j = 0; j < 24; j++) { out[i * 24 + j] = 0; out[j * 24 + i] = 0; }
  };
  const levels = [L0];
  const t0 = Date.now();
  while (3 * levels[levels.length - 1].nn > maxCoarse && levels.length < 12) {
    const F = levels[levels.length - 1];
    const C = coarsen(F, levels.length === 1 ? childMat0 : null);
    if (C.nn > 0.85 * F.nn) break; // not coarsening any more (very thin part)
    levels.push(C);
  }
  // fine-level operator with penalties and fixed DOFs; coarse levels element-by-element
  const ndof = 3 * mesh.nn;
  const fineApply = (x, y) => {
    levelMatvec(L0, x, y);
    for (const p of penalties) {
      const d = 3 * p.node, n = p.n, un = x[d] * n[0] + x[d + 1] * n[1] + x[d + 2] * n[2];
      y[d] += kpen * un * n[0]; y[d + 1] += kpen * un * n[1]; y[d + 2] += kpen * un * n[2];
    }
    for (let i = 0; i < ndof; i++) if (fixedDof[i]) y[i] = 0;
  };
  levels.forEach((L, l) => {
    L.apply = l === 0 ? fineApply : (x, y) => levelMatvec(L, x, y);
    const d = diagOf(L, l === 0 ? dd => { for (const p of penalties) for (let k = 0; k < 3; k++) dd[3 * p.node + k] += kpen * p.n[k] * p.n[k]; } : null);
    let dmax = 0; for (let i = 0; i < d.length; i++) dmax = Math.max(dmax, d[i]);
    L.Dinv = new Float64Array(d.length);
    for (let i = 0; i < d.length; i++) L.Dinv[i] = (l === 0 && fixedDof[i]) || !(d[i] > dmax * 1e-12) ? 0 : 1 / d[i];
    const n = 3 * L.nn;
    L.r = new Float64Array(n); L.x = new Float64Array(n); L.b = new Float64Array(n); L.d = new Float64Array(n); L.t = new Float64Array(n);
  });
  const coarsest = levels[levels.length - 1];
  const direct = 3 * coarsest.nn <= 4000;
  for (let l = 0; l < levels.length - (direct ? 1 : 0); l++) levels[l].lmax = lambdaMax(3 * levels[l].nn, levels[l].apply, levels[l].Dinv);
  if (direct) coarsest.chol = denseCholesky(coarsest);
  const deg = opts.degree ?? 2;

  // Chebyshev smoothing of A x = b on level L (x updated in place), interval [0.1, 1.1] * lmax.
  function smooth(L, b, x, steps) {
    const n = 3 * L.nn, { r, d, t, Dinv } = L;
    const lmax = 1.1 * L.lmax, lmin = 0.1 * L.lmax;
    const theta = (lmax + lmin) / 2, delta = (lmax - lmin) / 2, sigma = theta / delta;
    let rho = 1 / sigma;
    L.apply(x, t);
    for (let i = 0; i < n; i++) { r[i] = b[i] - t[i]; d[i] = Dinv[i] * r[i] / theta; }
    for (let k = 1; k <= steps; k++) {
      for (let i = 0; i < n; i++) x[i] += d[i];
      if (k === steps) break;
      L.apply(d, t);
      const rhoN = 1 / (2 * sigma - rho);
      for (let i = 0; i < n; i++) { r[i] -= t[i]; d[i] = rhoN * rho * d[i] + 2 * rhoN / delta * Dinv[i] * r[i]; }
      rho = rhoN;
    }
  }
  // V-cycle: returns x ≈ A_l^-1 b in levels[l].x
  function vcycle(l, b) {
    const L = levels[l], x = L.x;
    x.fill(0);
    if (l === levels.length - 1) {
      if (L.chol) choleskySolve(L.chol, b, x); else smooth(L, b, x, 30);
      return x;
    }
    smooth(L, b, x, deg);
    // residual
    L.apply(x, L.t);
    const n = 3 * L.nn, res = L.r;
    for (let i = 0; i < n; i++) res[i] = b[i] - L.t[i];
    if (l === 0) for (let i = 0; i < n; i++) if (fixedDof[i]) res[i] = 0;
    const C = levels[l + 1], P = C.P, bc = C.b;
    bc.fill(0);
    for (let f = 0; f < L.nn; f++) {
      const r0 = res[3 * f], r1 = res[3 * f + 1], r2 = res[3 * f + 2];
      for (let q = P.ptr[f]; q < P.ptr[f + 1]; q++) { const c = 3 * P.idx[q], w = P.w[q]; bc[c] += w * r0; bc[c + 1] += w * r1; bc[c + 2] += w * r2; }
    }
    const ec = vcycle(l + 1, bc);
    for (let f = 0; f < L.nn; f++) {
      let e0 = 0, e1 = 0, e2 = 0;
      for (let q = P.ptr[f]; q < P.ptr[f + 1]; q++) { const c = 3 * P.idx[q], w = P.w[q]; e0 += w * ec[c]; e1 += w * ec[c + 1]; e2 += w * ec[c + 2]; }
      x[3 * f] += e0; x[3 * f + 1] += e1; x[3 * f + 2] += e2;
    }
    if (l === 0) for (let i = 0; i < n; i++) if (fixedDof[i]) x[i] = 0;
    smooth(L, b, x, deg);
    return x;
  }
  return {
    levels, setupMs: Date.now() - t0, degree: deg,
    describe: () => levels.map((L, i) => `L${i}: ${L.ne} el, ${L.nn} nodes${i ? `, ${L.shared} shared + ${L.explicit} own matrices` : ''}`).join('; '),
    // z = M^-1 r
    precondition(r, z) { z.set(vcycle(0, r)); },
  };
}
