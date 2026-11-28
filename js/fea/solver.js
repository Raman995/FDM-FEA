// Matrix-free preconditioned conjugate gradient solver for voxel meshes, stress recovery
// and layer-aware failure evaluation.
import { buildHexOperators } from './hex8.js';
import { stiffnessMatrix } from './materials.js';
import { buildMultigrid } from './multigrid.js';

function setupSolve(mesh, bc, mat, opts) {
  const { ne, nn, conn, alphaE } = mesh;
  const s = mesh.grid.s;
  const C = stiffnessMatrix(mat);
  const ops = buildHexOperators(C, s);
  const K0 = ops.K;
  const ndof = 3 * nn;
  const { F, fixedDof, uPres, penalties } = bc;
  // penalty stiffness: large relative to typical nodal stiffness
  let kmax = 0; for (let i = 0; i < 24; i++) kmax = Math.max(kmax, K0[i * 25]);
  const kpen = (opts.penaltyFactor ?? 1e3) * kmax;

  const ue = new Float64Array(24);
  const matvec = (x, y) => {
    y.fill(0);
    for (let e = 0; e < ne; e++) {
      const a = alphaE[e], o = e * 8;
      for (let n = 0; n < 8; n++) { const d = 3 * conn[o + n]; ue[3 * n] = x[d]; ue[3 * n + 1] = x[d + 1]; ue[3 * n + 2] = x[d + 2]; }
      for (let i = 0; i < 24; i++) {
        let sum = 0; const r = i * 24;
        for (let j = 0; j < 24; j++) sum += K0[r + j] * ue[j];
        y[3 * conn[o + (i / 3 | 0)] + (i % 3)] += a * sum;
      }
    }
    for (const p of penalties) {
      const d = 3 * p.node, n = p.n;
      const un = x[d] * n[0] + x[d + 1] * n[1] + x[d + 2] * n[2];
      y[d] += kpen * un * n[0]; y[d + 1] += kpen * un * n[1]; y[d + 2] += kpen * un * n[2];
    }
  };
  // Jacobi preconditioner
  const diag = new Float64Array(ndof);
  for (let e = 0; e < ne; e++) for (let i = 0; i < 24; i++) diag[3 * conn[e * 8 + (i / 3 | 0)] + (i % 3)] += alphaE[e] * K0[i * 25];
  for (const p of penalties) for (let k = 0; k < 3; k++) diag[3 * p.node + k] += kpen * p.n[k] * p.n[k];
  const Minv = new Float64Array(ndof);
  for (let i = 0; i < ndof; i++) Minv[i] = fixedDof[i] || diag[i] <= 0 ? 0 : 1 / diag[i];

  // RHS: b = F - K u_p on free dofs
  const u = new Float64Array(ndof), tmp = new Float64Array(ndof);
  let hasPres = false;
  for (let i = 0; i < ndof; i++) if (fixedDof[i] && uPres[i] !== 0) { u[i] = uPres[i]; hasPres = true; }
  const b = new Float64Array(ndof);
  if (hasPres) matvec(u, tmp);
  for (let i = 0; i < ndof; i++) b[i] = fixedDof[i] ? 0 : F[i] - (hasPres ? tmp[i] : 0);

  // Preconditioner: geometric multigrid V-cycle (default), or plain Jacobi for tiny meshes / on request.
  const useMG = (opts.preconditioner ?? 'multigrid') === 'multigrid' && ne >= (opts.mgMinElements ?? 500);
  let mg = null;
  if (useMG) {
    try { mg = buildMultigrid({ mesh, K0, fixedDof, penalties, kpen }, opts.multigrid); }
    catch (err) { mg = null; }
  }
  const prec = mg ? (rv, zv) => mg.precondition(rv, zv) : (rv, zv) => { for (let i = 0; i < ndof; i++) zv[i] = Minv[i] * rv[i]; };

  return { mesh, ne, nn, ndof, K0, kpen, F, fixedDof, uPres, penalties, matvec, Minv, mg, prec, b, u, tmp, ops };
}

function pcg(S, opts, x0) {
  const { ne, nn, ndof, F, fixedDof, penalties, matvec, mg, prec, b, u, tmp, ops } = S;
  const x = new Float64Array(ndof), r = Float64Array.from(b), z = new Float64Array(ndof), p = new Float64Array(ndof), q = new Float64Array(ndof);
  if (x0) { // warm start (e.g. from the GPU solve)
    for (let i = 0; i < ndof; i++) x[i] = fixedDof[i] ? 0 : x0[i];
    matvec(x, tmp);
    for (let i = 0; i < ndof; i++) r[i] = fixedDof[i] ? 0 : b[i] - tmp[i];
  }
  let bnorm = 0; for (let i = 0; i < ndof; i++) bnorm += b[i] * b[i]; bnorm = Math.sqrt(bnorm);
  const tol = opts.tol ?? 1e-7, maxIt = opts.maxIter ?? Math.max(2000, 20 * Math.cbrt(ne) * 30);
  let it = 0, rel = 0, converged = bnorm === 0;
  if (!converged) {
    prec(r, z);
    for (let i = 0; i < ndof; i++) p[i] = z[i];
    let rz = 0; for (let i = 0; i < ndof; i++) rz += r[i] * z[i];
    rel = Math.sqrt(r.reduce((a, v) => a + v * v, 0)) / bnorm;
    if (rel < tol) { converged = true; it = 0; }
    const onProgress = opts.onProgress || (() => {});
    let lastReport = 0;
    for (it = converged ? 0 : 1; !converged && it <= maxIt; it++) {
      matvec(p, q);
      for (let i = 0; i < ndof; i++) if (fixedDof[i]) q[i] = 0;
      let pq = 0; for (let i = 0; i < ndof; i++) pq += p[i] * q[i];
      if (pq <= 0) break;
      const al = rz / pq;
      let rr = 0;
      for (let i = 0; i < ndof; i++) { x[i] += al * p[i]; r[i] -= al * q[i]; rr += r[i] * r[i]; }
      rel = Math.sqrt(rr) / bnorm;
      if (it - lastReport >= (mg ? 1 : 25)) { onProgress({ iter: it, residual: rel }); lastReport = it; }
      if (rel < tol) { converged = true; break; }
      prec(r, z);
      let rzn = 0; for (let i = 0; i < ndof; i++) rzn += r[i] * z[i];
      const be = rzn / rz; rz = rzn;
      for (let i = 0; i < ndof; i++) p[i] = z[i] + be * p[i];
    }
  }
  for (let i = 0; i < ndof; i++) if (!fixedDof[i]) u[i] = x[i];

  // Reactions R = K u - F at constrained nodes (fixed dofs + penalty dofs)
  matvec(u, tmp);
  const reaction = [0, 0, 0];
  const pen = new Uint8Array(nn); for (const pp of penalties) pen[pp.node] = 1;
  for (let n = 0; n < nn; n++) {
    for (let k = 0; k < 3; k++) {
      const d = 3 * n + k;
      if (fixedDof[d] || pen[n]) reaction[k] += tmp[d] - F[d];
    }
  }
  return { u, iterations: it, residual: rel, converged, ops, reaction, solver: mg ? `multigrid (${mg.levels.length} levels)` : 'Jacobi' };
}


// CPU solve (Node, tests, and browsers without WebGPU).
export function solveStatic(mesh, bc, mat, opts = {}) {
  const S = setupSolve(mesh, bc, mat, opts);
  return pcg(S, opts, opts.x0);
}

// Solve on the GPU (WebGPU, single precision, multigrid-preconditioned CG), then polish the
// result to full double precision on the CPU with a few MG-PCG iterations. Falls back to the
// CPU solver when WebGPU is missing or fails.
export async function solveStaticAsync(mesh, bc, mat, opts = {}) {
  const S = setupSolve(mesh, bc, mat, opts);
  let gpuInfo = null;
  if (opts.gpu && S.mg && typeof navigator !== 'undefined' && navigator.gpu) {
    let solver = null;
    try {
      const { createGpuSolver } = await import('./gpu.js');
      const t = Date.now();
      solver = await createGpuSolver(S);
      if (solver) {
        // Mixed-precision iterative refinement: the GPU solves for a correction in single
        // precision, the CPU keeps the solution and computes the true residual in double.
        const { ndof, b, fixedDof, matvec } = S, tol = opts.tol ?? 1e-7;
        const x = new Float64Array(ndof), r = Float64Array.from(b), Ax = new Float64Array(ndof);
        let bnorm = 0; for (let i = 0; i < ndof; i++) bnorm += b[i] * b[i]; bnorm = Math.sqrt(bnorm);
        let rel = 1, its = 0;
        for (let outer = 0; outer < 8 && rel > tol && bnorm > 0; outer++) {
          const g = await solver.solve(r, 1e-2, p => opts.onProgress?.({ ...p, iter: its + p.iter, residual: rel * p.residual }));
          its += g.iterations;
          for (let i = 0; i < ndof; i++) if (!fixedDof[i]) x[i] += g.x[i];
          matvec(x, Ax);
          let rr = 0; for (let i = 0; i < ndof; i++) { r[i] = fixedDof[i] ? 0 : b[i] - Ax[i]; rr += r[i] * r[i]; }
          const relN = Math.sqrt(rr) / bnorm;
          if (!(relN < 0.5 * rel)) { rel = Math.min(rel, relN); break; } // no longer improving
          rel = relN;
        }
        gpuInfo = { x, iterations: its, residual: rel, ms: Date.now() - t, adapter: solver.adapter };
      }
    } catch (err) { gpuInfo = { error: String(err.message || err) }; }
    finally { solver?.destroy(); }
  }
  const res = pcg(S, opts, gpuInfo?.x);
  if (gpuInfo?.x) { res.solver = `GPU (${gpuInfo.adapter}) + ` + res.solver; res.gpuIterations = gpuInfo.iterations; res.gpuMs = gpuInfo.ms; res.gpuResidual = gpuInfo.residual; }
  else if (gpuInfo?.error) res.gpuError = gpuInfo.error;
  return res;
}

// Nodal-averaged stress tensors (from element-corner stresses) and strength factors.
export function recoverStress(mesh, u, ops) {
  const { ne, nn, conn, alphaE, alphaS } = mesh;
  const S = ops.cornerStress;
  const sig = new Float64Array(6 * nn), cnt = new Float64Array(nn), str = new Float64Array(nn);
  const elemVM = new Float32Array(ne);
  const ue = new Float64Array(24);
  const centre = ops.centerStress;
  for (let e = 0; e < ne; e++) {
    const o = e * 8, a = alphaE[e];
    for (let n = 0; n < 8; n++) { const d = 3 * conn[o + n]; ue[3 * n] = u[d]; ue[3 * n + 1] = u[d + 1]; ue[3 * n + 2] = u[d + 2]; }
    for (let c = 0; c < 8; c++) {
      const id = conn[o + c];
      for (let k = 0; k < 6; k++) {
        let sum = 0; const row = c * 144 + k * 24;
        for (let j = 0; j < 24; j++) sum += S[row + j] * ue[j];
        sig[6 * id + k] += a * sum;
      }
      cnt[id] += 1; str[id] += alphaS[e];
    }
    const t = [0, 0, 0, 0, 0, 0];
    for (let k = 0; k < 6; k++) { let sum = 0; for (let j = 0; j < 24; j++) sum += centre[k * 24 + j] * ue[j]; t[k] = a * sum; }
    elemVM[e] = vonMises(t);
  }
  for (let n = 0; n < nn; n++) { for (let k = 0; k < 6; k++) sig[6 * n + k] /= cnt[n]; str[n] /= cnt[n]; }
  return { sig, strength: str, elemVM };
}

export function vonMises(t) {
  const [sx, sy, sz, tyz, txz, txy] = t;
  return Math.sqrt(0.5 * ((sx - sy) ** 2 + (sy - sz) ** 2 + (sz - sx) ** 2) + 3 * (tyz * tyz + txz * txz + txy * txy));
}

// Principal stresses of a symmetric 3x3 tensor (descending).
export function principal(t) {
  const [a, b, c, yz, xz, xy] = t;
  const p1 = xy * xy + xz * xz + yz * yz;
  const q = (a + b + c) / 3;
  if (p1 < 1e-20 * (a * a + b * b + c * c + 1e-30)) return [a, b, c].sort((x, y) => y - x);
  const p2 = (a - q) ** 2 + (b - q) ** 2 + (c - q) ** 2 + 2 * p1;
  const p = Math.sqrt(p2 / 6);
  const B = [(a - q) / p, xy / p, xz / p, (b - q) / p, yz / p, (c - q) / p];
  const detB = B[0] * (B[3] * B[5] - B[4] * B[4]) - B[1] * (B[1] * B[5] - B[4] * B[2]) + B[2] * (B[1] * B[4] - B[3] * B[2]);
  const r = Math.max(-1, Math.min(1, detB / 2));
  const phi = Math.acos(r) / 3;
  const e1 = q + 2 * p * Math.cos(phi), e3 = q + 2 * p * Math.cos(phi + 2 * Math.PI / 3);
  return [e1, 3 * q - e1 - e3, e3];
}

// Layer-aware failure evaluation at one point (stress in BUILD frame, strength factor f).
// Returns { FIlayer, FIbead, FIth, SF, SFiso, mode }
export function failureAt(t, mat, f) {
  const [sx, sy, sz, tyz, txz, txy] = t;
  const Xt = mat.Xt * f, Xc = mat.Xc * f, Zt = mat.Zt * f, Zc = mat.Zc * f, Sz = mat.Sz * f;
  const tz2 = tyz * tyz + txz * txz;
  // 1) Interlayer (delamination) - quadratic interaction of peel and interlayer shear.
  const peel = Math.max(sz, 0);
  const FIlayer = (peel / Zt) ** 2 + tz2 / (Sz * Sz) + (sz < 0 ? (sz / Zc) ** 2 : 0);
  // 2) In-layer (bead / intralayer) failure: von Mises vs in-plane strength, sign aware.
  const pr = principal(t);
  const vm = vonMises(t);
  const Xb = Math.abs(pr[0]) >= Math.abs(pr[2]) ? (pr[0] >= 0 ? Xt : Xc) : (pr[2] >= 0 ? Xt : Xc);
  const FIbead = (vm / Xb) ** 2;
  // 3) Transversely isotropic Tsai-Hill, evaluated on in-plane principal stresses so it is
  //    invariant to the raster rotation about the build axis.
  const cxy = 0.5 * (sx + sy), rxy = Math.hypot(0.5 * (sx - sy), txy);
  const s1 = cxy + rxy, s2 = cxy - rxy;
  const X1 = s1 >= 0 ? Xt : Xc, X2 = s2 >= 0 ? Xt : Xc, Z = sz >= 0 ? Zt : Zc;
  const iX1 = 1 / (X1 * X1), iX2 = 1 / (X2 * X2), iZ = 1 / (Z * Z);
  const H = 0.5 * (iX1 + iX2 - iZ), G = 0.5 * (iZ + iX1 - iX2), Fh = 0.5 * (iX2 + iZ - iX1);
  const FIth = Math.max(0, iX1 * s1 * s1 + iX2 * s2 * s2 + iZ * sz * sz - 2 * H * s1 * s2 - 2 * G * sz * s1 - 2 * Fh * s2 * sz + tz2 / (Sz * Sz));
  const crit = mat.criterion === 'tsaihill' ? FIth : Math.max(FIlayer, FIbead);
  const SF = crit > 0 ? 1 / Math.sqrt(crit) : Infinity;
  const SFiso = vm > 0 ? (pr[0] >= -pr[2] ? mat.Xt : mat.Xc) * f / vm : Infinity; // what isotropic FEA would predict
  let mode = 'bead';
  if (mat.criterion === 'tsaihill') mode = ((peel / Zt) ** 2 + tz2 / (Sz * Sz)) > 0.5 * FIth ? 'layer' : 'bead';
  else mode = FIlayer >= FIbead ? 'layer' : 'bead';
  return { FIlayer, FIbead, FIth, SF, SFiso, mode, vm, pr };
}

// Compute display fields + summary.
export function evaluate(mesh, sol, stress, mat, R, bc) {
  const nn = mesh.nn;
  const { sig, strength } = stress;
  const fields = {
    vonMises: new Float32Array(nn), maxPrincipal: new Float32Array(nn), minPrincipal: new Float32Array(nn),
    interlayerNormal: new Float32Array(nn), interlayerShear: new Float32Array(nn),
    safetyFactor: new Float32Array(nn), safetyFactorIso: new Float32Array(nn),
    layerIndex: new Float32Array(nn), beadIndex: new Float32Array(nn), displacement: new Float32Array(nn),
  };
  const fixedNode = new Uint8Array(nn);
  for (let i = 0; i < nn; i++) if (bc.fixedDof[3 * i]) fixedNode[i] = 1;
  for (const p of bc.penalties) fixedNode[p.node] = 1;
  const t = [0, 0, 0, 0, 0, 0];
  const best = {};
  const track = (key, val, id, wantMin = false) => {
    if (!Number.isFinite(val)) return;
    const b = best[key];
    if (!b || (wantMin ? val < b.value : val > b.value)) best[key] = { value: val, node: id };
  };
  const vmList = new Float32Array(nn);
  for (let n = 0; n < nn; n++) {
    for (let k = 0; k < 6; k++) t[k] = sig[6 * n + k];
    const fl = failureAt(t, mat, strength[n]);
    const ux = sol.u[3 * n], uy = sol.u[3 * n + 1], uz = sol.u[3 * n + 2];
    const dm = Math.hypot(ux, uy, uz);
    fields.vonMises[n] = fl.vm; vmList[n] = fl.vm;
    fields.maxPrincipal[n] = fl.pr[0]; fields.minPrincipal[n] = fl.pr[2];
    fields.interlayerNormal[n] = t[2]; fields.interlayerShear[n] = Math.hypot(t[3], t[4]);
    fields.safetyFactor[n] = Math.min(fl.SF, 1e6); fields.safetyFactorIso[n] = Math.min(fl.SFiso, 1e6);
    fields.layerIndex[n] = Math.sqrt(fl.FIlayer); fields.beadIndex[n] = Math.sqrt(fl.FIbead);
    fields.displacement[n] = dm;
    track('vonMises', fl.vm, n); track('maxPrincipal', fl.pr[0], n); track('minPrincipal', fl.pr[2], n, true);
    track('interlayerTension', t[2], n); track('interlayerCompression', t[2], n, true);
    track('interlayerShear', fields.interlayerShear[n], n);
    track('displacement', dm, n);
    track('SF', fl.SF, n, true); track('SFiso', fl.SFiso, n, true);
    if (!fixedNode[n]) { track('SFawayFromFixtures', fl.SF, n, true); track('vonMisesAwayFromFixtures', fl.vm, n); }
  }
  const modeAt = id => { for (let k = 0; k < 6; k++) t[k] = sig[6 * id + k]; return failureAt(t, mat, strength[id]).mode; };
  const loc = id => {
    const c = mesh.coords;
    const q = [c[3 * id], c[3 * id + 1], c[3 * id + 2]];
    return [R[0] * q[0] + R[3] * q[1] + R[6] * q[2], R[1] * q[0] + R[4] * q[1] + R[7] * q[2], R[2] * q[0] + R[5] * q[1] + R[8] * q[2]];
  };
  const out = {};
  for (const [k, v] of Object.entries(best)) out[k] = { value: v.value, location: loc(v.node), node: v.node };
  const sorted = Array.from(vmList).sort((a, b) => a - b);
  out.vonMises99 = sorted[Math.floor(0.99 * (sorted.length - 1))];
  if (out.SF) out.SF.mode = modeAt(out.SF.node);
  if (out.SFawayFromFixtures) out.SFawayFromFixtures.mode = modeAt(out.SFawayFromFixtures.node);
  return { fields, summary: out };
}
