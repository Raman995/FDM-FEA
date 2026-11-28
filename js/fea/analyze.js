// End-to-end analysis pipeline (runs in a Web Worker in the browser, or directly in Node).
import { MATERIALS, effectiveMaterial } from './materials.js';
import { meshVolume, buildRotation, voxelize, keepLargestComponent, buildMesh, bbox } from './geometry.js';
import { applyBoundaryConditions } from './loads.js';
import { solveStaticAsync, recoverStress, evaluate } from './solver.js';

export function elementSizeFor(tris, targetElements) {
  const V = Math.abs(meshVolume(tris));
  const bb = bbox(tris);
  const diag = Math.hypot(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]);
  if (V <= 0) return diag / 40;
  return Math.cbrt(V / targetElements);
}

// job: { tris: Float32Array, buildDir:[x,y,z], material: {...} or key, print:{...},
//        criterion, fixtures:[], loads:[], elementSize?, targetElements? }
export async function runAnalysis(job, onProgress = () => {}) {
  const t0 = Date.now();
  const tris = job.tris;
  const base = typeof job.material === 'string' ? MATERIALS[job.material] : job.material;
  if (!base) throw new Error('Unknown material');
  const mat = effectiveMaterial(base, job.print || {});
  mat.criterion = job.criterion || 'mode';
  const R = buildRotation(job.buildDir || [0, 0, 1]);
  const s = job.elementSize || elementSizeFor(tris, job.targetElements || 30000);
  onProgress({ stage: 'Voxelising part in the build frame', pct: 2 });
  const grid = voxelize(tris, R, s);
  const comp = keepLargestComponent(grid);
  const mesh = buildMesh(grid, mat);
  if (mesh.ne === 0) throw new Error('Meshing produced no elements. Is the STL closed (watertight) and in mm?');
  const warnings = [];
  if (comp.removed) warnings.push(`${comp.removed} voxel(s) in ${comp.components - 1} disconnected island(s) were removed.`);
  const Vstl = Math.abs(meshVolume(tris)), Vmesh = mesh.ne * s * s * s;
  if (Vstl > 0 && Math.abs(Vmesh / Vstl - 1) > 0.15) warnings.push(`Mesh volume differs from the CAD volume by ${Math.round(100 * (Vmesh / Vstl - 1))}%. Refine the mesh for thin features.`);
  if (base.warning) warnings.push(base.warning);
  onProgress({ stage: `Applying loads and fixtures (${mesh.ne.toLocaleString()} elements)`, pct: 8 });
  const bc = applyBoundaryConditions(mesh, tris, R, job.fixtures || [], job.loads || [], mat);
  warnings.push(...bc.warnings);
  if (!bc.fixedNodeCount) throw new Error('Add at least one fixture so the part cannot fly away.');
  onProgress({ stage: 'Solving', pct: 10 });
  const tSolve = Date.now();
  const sol = await solveStaticAsync(mesh, bc, mat, {
    tol: job.tol, preconditioner: job.preconditioner, gpu: job.gpu,
    onProgress: p => onProgress({ stage: `Solving${p.gpu ? ' on the GPU' : ''}: iteration ${p.iter}, residual ${p.residual.toExponential(1)}`, pct: 10 + 80 * Math.min(1, Math.log10(1 / Math.max(p.residual, 1e-12)) / 7) }),
  });
  const solveMs = Date.now() - tSolve;
  if (sol.gpuError) warnings.push(`The GPU solver could not run (${sol.gpuError}), so the CPU solver was used.`);
  if (!sol.converged) warnings.push(`Solver stopped after ${sol.iterations} iterations (residual ${sol.residual.toExponential(1)}). The part may be under-constrained (free to slide or rotate).`);
  onProgress({ stage: 'Recovering stresses', pct: 92 });
  const stress = recoverStress(mesh, sol.u, sol.ops);
  const ev = evaluate(mesh, sol, stress, mat, R, bc);
  // Equilibrium check (part frame)
  const Rt = v => [R[0] * v[0] + R[3] * v[1] + R[6] * v[2], R[1] * v[0] + R[4] * v[1] + R[7] * v[2], R[2] * v[0] + R[5] * v[1] + R[8] * v[2]];
  const applied = Rt(bc.totals.force), reaction = Rt(sol.reaction);
  const bb = bbox(tris);
  const size = Math.hypot(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]);
  if (ev.summary.displacement && ev.summary.displacement.value > 0.1 * size) warnings.push('Displacements exceed 10% of the part size: linear analysis is not valid at this load (or the part is under-constrained).');
  // Part-frame node coordinates and displacements for display.
  const nn = mesh.nn;
  const pos = new Float32Array(3 * nn), disp = new Float32Array(3 * nn);
  for (let i = 0; i < nn; i++) {
    const p = Rt([mesh.coords[3 * i], mesh.coords[3 * i + 1], mesh.coords[3 * i + 2]]);
    const d = Rt([sol.u[3 * i], sol.u[3 * i + 1], sol.u[3 * i + 2]]);
    pos.set(p, 3 * i); disp.set(d, 3 * i);
  }
  const mass = mesh.alphaRho.reduce((a, b) => a + b, 0) * s * s * s * mat.density * 1e-3; // grams
  return {
    R, elementSize: s, mesh: {
      ne: mesh.ne, nn, faces: mesh.faces, nodeId: mesh.nodeId, nx: grid.nx, ny: grid.ny, nz: grid.nz, origin: grid.origin, solid: grid.solid,
    },
    pos, disp, fields: ev.fields, summary: {
      ...ev.summary, applied, reaction, iterations: sol.iterations, residual: sol.residual, converged: sol.converged,
      elements: mesh.ne, nodes: nn, elementSize: s, solver: sol.solver, solveMs, gpuError: sol.gpuError, gpuIterations: sol.gpuIterations, gpuResidual: sol.gpuResidual, gpuMs: sol.gpuMs, massGrams: mass, timeMs: Date.now() - t0,
      material: { label: base.label, Exy: mat.Exy, Ez: mat.Ez, Xt: mat.Xt, Xc: mat.Xc, Zt: mat.Zt, Zc: mat.Zc, Sz: mat.Sz, layerFactor: mat.layerFactor },
    }, warnings,
  };
}
