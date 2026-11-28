// Map face selections (lists of STL triangle indices in the PART frame) onto the voxel
// mesh, producing nodal forces and constraints in the BUILD frame.
import { rotate } from './geometry.js';

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

// Area-weighted sample points over the selected triangles (part frame).
export function sampleFaces(tris, faceIdx, spacing) {
  const pts = [], nrm = [], area = [];
  for (const t of faceIdx) {
    const o = t * 9;
    const A = [tris[o], tris[o + 1], tris[o + 2]], B = [tris[o + 3], tris[o + 4], tris[o + 5]], C = [tris[o + 6], tris[o + 7], tris[o + 8]];
    const ab = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], ac = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
    const cr = cross(ab, ac); const a2 = Math.hypot(cr[0], cr[1], cr[2]);
    if (a2 < 1e-14) continue;
    const n = [cr[0] / a2, cr[1] / a2, cr[2] / a2];
    const L = Math.max(Math.hypot(...ab), Math.hypot(...ac), Math.hypot(B[0] - C[0], B[1] - C[1], B[2] - C[2]));
    const N = Math.max(1, Math.min(200, Math.ceil(L / spacing)));
    const dA = a2 / 2 / (N * N);
    // N^2 sub-triangles of the barycentric subdivision; centroid of each.
    for (let i = 0; i < N; i++) for (let j = 0; j < N - i; j++) {
      for (const up of [0, 1]) {
        if (up && i + j >= N - 1) continue;
        let u, v;
        if (!up) { u = (i + 1 / 3) / N; v = (j + 1 / 3) / N; } else { u = (i + 2 / 3) / N; v = (j + 2 / 3) / N; }
        pts.push([A[0] + u * ab[0] + v * ac[0], A[1] + u * ab[1] + v * ac[1], A[2] + u * ab[2] + v * ac[2]]);
        nrm.push(n); area.push(dA);
      }
    }
  }
  return { pts, nrm, area };
}

export function selectionInfo(tris, faceIdx) {
  let A = 0; const c = [0, 0, 0], n = [0, 0, 0];
  for (const t of faceIdx) {
    const o = t * 9;
    const ab = [tris[o + 3] - tris[o], tris[o + 4] - tris[o + 1], tris[o + 5] - tris[o + 2]];
    const ac = [tris[o + 6] - tris[o], tris[o + 7] - tris[o + 1], tris[o + 8] - tris[o + 2]];
    const cr = cross(ab, ac); const a = Math.hypot(...cr) / 2;
    A += a;
    for (let k = 0; k < 3; k++) { c[k] += a * (tris[o + k] + tris[o + 3 + k] + tris[o + 6 + k]) / 3; n[k] += cr[k] / 2; }
  }
  return { area: A, centroid: A ? c.map(v => v / A) : c, normal: norm(n) };
}

// Nearest boundary node to a build-frame point, searching +/- r node spacings.
function makeNearest(mesh) {
  const { grid, nodeId, boundary, coords } = mesh;
  const NX = grid.nx + 1, NY = grid.ny + 1, NZ = grid.nz + 1, s = grid.s, o = grid.origin;
  return (q, r = 2) => {
    const gi = Math.round((q[0] - o[0]) / s), gj = Math.round((q[1] - o[1]) / s), gk = Math.round((q[2] - o[2]) / s);
    let best = -1, bd = Infinity;
    for (let dk = -r; dk <= r; dk++) for (let dj = -r; dj <= r; dj++) for (let di = -r; di <= r; di++) {
      const i = gi + di, j = gj + dj, k = gk + dk;
      if (i < 0 || j < 0 || k < 0 || i >= NX || j >= NY || k >= NZ) continue;
      const id = nodeId[i + NX * (j + NY * k)];
      if (id < 0 || !boundary[id]) continue;
      const d = (coords[3 * id] - q[0]) ** 2 + (coords[3 * id + 1] - q[1]) ** 2 + (coords[3 * id + 2] - q[2]) ** 2;
      if (d < bd) { bd = d; best = id; }
    }
    return best;
  };
}

// Returns { F: Float64Array(3nn), fixedDof: Uint8Array(3nn), uPres: Float64Array(3nn),
//           penalties: [{node, n:[3]}], applied: summary, warnings }
export function applyBoundaryConditions(mesh, tris, R, fixtures, loads, mat) {
  const nn = mesh.nn, s = mesh.grid.s;
  const F = new Float64Array(3 * nn), fixedDof = new Uint8Array(3 * nn), uPres = new Float64Array(3 * nn);
  const penalties = [];
  const warnings = [];
  const nearest = makeNearest(mesh);
  const spacing = s * 0.5;
  const toBuild = v => rotate(R, v);
  const mapSamples = (faces) => {
    const smp = sampleFaces(tris, faces, spacing);
    const node = new Int32Array(smp.pts.length);
    let miss = 0;
    for (let i = 0; i < smp.pts.length; i++) {
      node[i] = nearest(toBuild(smp.pts[i]));
      if (node[i] < 0) miss++;
    }
    if (miss > smp.pts.length * 0.2) warnings.push(`${Math.round(100 * miss / smp.pts.length)}% of a selection could not be mapped to the mesh (feature thinner than the element size?). Refine the mesh.`);
    return { ...smp, node };
  };
  const totals = { force: [0, 0, 0], moment: [0, 0, 0] };
  const addF = (id, f) => { F[3 * id] += f[0]; F[3 * id + 1] += f[1]; F[3 * id + 2] += f[2]; };
  const fixedNodes = new Set();

  for (const fx of fixtures) {
    if (!fx.faces?.length) { warnings.push(`Fixture "${fx.name || fx.type}" has no faces selected; ignored.`); continue; }
    const m = mapSamples(fx.faces);
    if (fx.type === 'fixed' || fx.type === 'displacement') {
      const u = fx.type === 'displacement' ? toBuild(fx.vector || [0, 0, 0]) : [0, 0, 0];
      for (const id of m.node) if (id >= 0) {
        for (let k = 0; k < 3; k++) { fixedDof[3 * id + k] = 1; uPres[3 * id + k] = u[k]; }
        fixedNodes.add(id);
      }
    } else if (fx.type === 'slider') {
      // no motion normal to the face; free tangentially. Node normals = area-averaged sample normals.
      const acc = new Map();
      m.node.forEach((id, i) => {
        if (id < 0) return;
        const nb = toBuild(m.nrm[i]); const a = acc.get(id) || [0, 0, 0];
        a[0] += nb[0] * m.area[i]; a[1] += nb[1] * m.area[i]; a[2] += nb[2] * m.area[i]; acc.set(id, a);
      });
      for (const [id, a] of acc) { penalties.push({ node: id, n: norm(a) }); fixedNodes.add(id); }
    } else if (fx.type === 'axes') {
      // constrain selected PART-frame axes
      const dirs = [];
      if (fx.axes?.x) dirs.push(toBuild([1, 0, 0]));
      if (fx.axes?.y) dirs.push(toBuild([0, 1, 0]));
      if (fx.axes?.z) dirs.push(toBuild([0, 0, 1]));
      const nodes = new Set([...m.node].filter(id => id >= 0));
      for (const id of nodes) { for (const d of dirs) penalties.push({ node: id, n: d }); fixedNodes.add(id); }
    }
  }

  for (const ld of loads) {
    const mag = +ld.magnitude || 0;
    if (ld.type === 'gravity') {
      const a = toBuild(norm(ld.dir || [0, 0, -1]));
      const acc = mag * 9810; // mm/s^2
      const Ve = s * s * s;
      const rho = mat.density * 1e-9; // tonne/mm^3 -> N with mm/s^2
      for (let e = 0; e < mesh.ne; e++) {
        const w = rho * mesh.alphaRho[e] * Ve * acc / 8;
        for (let n = 0; n < 8; n++) addF(mesh.conn[e * 8 + n], [a[0] * w, a[1] * w, a[2] * w]);
      }
      continue;
    }
    if (!ld.faces?.length) { warnings.push(`Load "${ld.name || ld.type}" has no faces selected; ignored.`); continue; }
    const m = mapSamples(ld.faces);
    const info = selectionInfo(tris, ld.faces);
    const Atot = m.area.reduce((a, b) => a + b, 0) || 1;
    const c = ld.point && ld.point.every(Number.isFinite) ? ld.point : info.centroid;
    const forEach = fn => { for (let i = 0; i < m.pts.length; i++) if (m.node[i] >= 0) fn(i); };
    const push = (i, fPart) => addF(m.node[i], toBuild(fPart));
    if (ld.type === 'force') {
      let d;
      if (ld.dirMode === 'normal-in') d = info.normal.map(v => -v);
      else if (ld.dirMode === 'normal-out') d = info.normal;
      else d = norm(ld.dir || [0, 0, 1]);
      forEach(i => push(i, d.map(v => v * mag * m.area[i] / Atot)));
    } else if (ld.type === 'pressure') {
      forEach(i => push(i, m.nrm[i].map(v => -v * mag * m.area[i])));
    } else if (ld.type === 'torque') {
      const a = norm(ld.axis || info.normal);
      let J = 0; const rr = [];
      for (let i = 0; i < m.pts.length; i++) {
        const r = [m.pts[i][0] - c[0], m.pts[i][1] - c[1], m.pts[i][2] - c[2]];
        const ra = dot(r, a); const rp = [r[0] - ra * a[0], r[1] - ra * a[1], r[2] - ra * a[2]];
        rr.push(rp); if (m.node[i] >= 0) J += dot(rp, rp) * m.area[i];
      }
      if (J < 1e-12) { warnings.push('Torque face lies on its own axis; no torque applied.'); continue; }
      forEach(i => push(i, cross(a, rr[i]).map(v => v * mag * m.area[i] / J)));
    } else if (ld.type === 'bending') {
      const a = norm(ld.axis || [1, 0, 0]);
      let nb = info.normal; const na = dot(nb, a); nb = norm([nb[0] - na * a[0], nb[1] - na * a[1], nb[2] - na * a[2]]);
      const e = cross(a, nb);
      let I = 0; const dd = [];
      for (let i = 0; i < m.pts.length; i++) {
        const d = (m.pts[i][0] - c[0]) * e[0] + (m.pts[i][1] - c[1]) * e[1] + (m.pts[i][2] - c[2]) * e[2];
        dd.push(d); if (m.node[i] >= 0) I += d * d * m.area[i];
      }
      if (I < 1e-12) { warnings.push('Bending face has no extent normal to the axis.'); continue; }
      // traction = k*d*nb with moment about a = +M
      forEach(i => push(i, nb.map(v => -v * mag * dd[i] * m.area[i] / I)));
    } else if (ld.type === 'bearing') {
      const d = norm(ld.dir || [0, 0, -1]);
      let W = 0; const w = [];
      for (let i = 0; i < m.pts.length; i++) { const wi = Math.max(0, -dot(m.nrm[i], d)); w.push(wi); if (m.node[i] >= 0) W += wi * wi * m.area[i]; }
      if (W < 1e-12) { warnings.push('Bearing load: no part of the face faces the load direction.'); continue; }
      forEach(i => push(i, m.nrm[i].map(v => -v * mag * w[i] * m.area[i] / W)));
    }
  }
  // Remove loads on fully fixed dofs (they go into reactions) - keep F but solver ignores them.
  let fsum = [0, 0, 0];
  for (let i = 0; i < nn; i++) for (let k = 0; k < 3; k++) fsum[k] += F[3 * i + k];
  totals.force = fsum;
  if (!fixedNodes.size) warnings.push('No fixtures: the part is free to move. Add at least one fixture.');
  return { F, fixedDof, uPres, penalties, totals, warnings, fixedNodeCount: fixedNodes.size };
}
