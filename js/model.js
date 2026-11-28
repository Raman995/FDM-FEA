// Main-thread model preparation: vertex welding, triangle adjacency (for face selection),
// display subdivision, and interpolation of FE results onto the display surface.
import { bbox, rotate } from './fea/geometry.js';

export function prepareModel(tris, maxSubTris = 400000) {
  const nt = tris.length / 9;
  const bb = bbox(tris);
  const diag = Math.hypot(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]) || 1;
  // weld
  const q = diag * 1e-6;
  const map = new Map(); const vid = new Int32Array(nt * 3); let nv = 0;
  for (let i = 0; i < nt * 3; i++) {
    const k = `${Math.round(tris[3 * i] / q)},${Math.round(tris[3 * i + 1] / q)},${Math.round(tris[3 * i + 2] / q)}`;
    let id = map.get(k); if (id === undefined) { id = nv++; map.set(k, id); }
    vid[i] = id;
  }
  // normals and adjacency
  const tn = new Float32Array(nt * 3);
  for (let t = 0; t < nt; t++) {
    const o = t * 9;
    const ux = tris[o + 3] - tris[o], uy = tris[o + 4] - tris[o + 1], uz = tris[o + 5] - tris[o + 2];
    const vx = tris[o + 6] - tris[o], vy = tris[o + 7] - tris[o + 1], vz = tris[o + 8] - tris[o + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; const l = Math.hypot(nx, ny, nz) || 1;
    tn[3 * t] = nx / l; tn[3 * t + 1] = ny / l; tn[3 * t + 2] = nz / l;
  }
  const edges = new Map();
  const adj = Array.from({ length: nt }, () => []);
  for (let t = 0; t < nt; t++) for (let e = 0; e < 3; e++) {
    const a = vid[3 * t + e], b = vid[3 * t + (e + 1) % 3];
    const k = a < b ? a * nv + b : b * nv + a;
    const other = edges.get(k);
    if (other === undefined) edges.set(k, t);
    else { adj[t].push(other); adj[other].push(t); }
  }
  // display subdivision: split each triangle into N^2 so the stress colouring is smooth
  let area = 0;
  for (let t = 0; t < nt; t++) {
    const o = t * 9;
    const ux = tris[o + 3] - tris[o], uy = tris[o + 4] - tris[o + 1], uz = tris[o + 5] - tris[o + 2];
    const vx = tris[o + 6] - tris[o], vy = tris[o + 7] - tris[o + 1], vz = tris[o + 8] - tris[o + 2];
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  }
  const target = Math.max(diag / 150, Math.sqrt(4 * area / Math.max(1, maxSubTris - nt)));
  const Ns = new Int32Array(nt);
  let nsub = 0, nvert = 0;
  for (let t = 0; t < nt; t++) {
    const o = t * 9;
    const L = Math.max(
      Math.hypot(tris[o + 3] - tris[o], tris[o + 4] - tris[o + 1], tris[o + 5] - tris[o + 2]),
      Math.hypot(tris[o + 6] - tris[o], tris[o + 7] - tris[o + 1], tris[o + 8] - tris[o + 2]),
      Math.hypot(tris[o + 6] - tris[o + 3], tris[o + 7] - tris[o + 4], tris[o + 8] - tris[o + 5]));
    const N = Math.max(1, Math.min(64, Math.ceil(L / target)));
    Ns[t] = N; nsub += N * N; nvert += (N + 1) * (N + 2) / 2;
  }
  const positions = new Float32Array(nvert * 3), normals = new Float32Array(nvert * 3);
  const indices = new Uint32Array(nsub * 3), subToOrig = new Int32Array(nsub), vertOrig = new Int32Array(nvert);
  let pv = 0, pi = 0, ps = 0;
  for (let t = 0; t < nt; t++) {
    const N = Ns[t], o = t * 9, base = pv;
    const id = (i, j) => base + i * (N + 1) - (i * (i - 1)) / 2 + j; // row i has N+1-i verts
    for (let i = 0; i <= N; i++) for (let j = 0; j <= N - i; j++) {
      const u = i / N, v = j / N, w = 1 - u - v;
      for (let k = 0; k < 3; k++) positions[3 * pv + k] = w * tris[o + k] + u * tris[o + 3 + k] + v * tris[o + 6 + k];
      normals.set([tn[3 * t], tn[3 * t + 1], tn[3 * t + 2]], 3 * pv);
      vertOrig[pv] = t; pv++;
    }
    for (let i = 0; i < N; i++) for (let j = 0; j < N - i; j++) {
      indices[pi++] = id(i, j); indices[pi++] = id(i + 1, j); indices[pi++] = id(i, j + 1); subToOrig[ps++] = t;
      if (i + j < N - 1) { indices[pi++] = id(i + 1, j); indices[pi++] = id(i + 1, j + 1); indices[pi++] = id(i, j + 1); subToOrig[ps++] = t; }
    }
  }
  return { tris, nt, bbox: bb, diag, tn, adj, sub: { positions, normals, indices, subToOrig, vertOrig } };
}

// Flood fill a "CAD face" from a seed triangle.
export function floodSelect(model, seed, mode = 'smooth', tolDeg = 30) {
  if (mode === 'facet') return [seed];
  const { tn, adj } = model;
  const cosTol = Math.cos(tolDeg * Math.PI / 180), cosPlanar = Math.cos(2 * Math.PI / 180);
  const seen = new Uint8Array(model.nt); const out = [seed]; seen[seed] = 1;
  const stack = [seed];
  while (stack.length) {
    const t = stack.pop();
    for (const u of adj[t]) {
      if (seen[u]) continue;
      const c = tn[3 * t] * tn[3 * u] + tn[3 * t + 1] * tn[3 * u + 1] + tn[3 * t + 2] * tn[3 * u + 2];
      const cs = tn[3 * seed] * tn[3 * u] + tn[3 * seed + 1] * tn[3 * u + 1] + tn[3 * seed + 2] * tn[3 * u + 2];
      if (mode === 'planar' ? cs < cosPlanar : c < cosTol) continue;
      seen[u] = 1; out.push(u); stack.push(u);
    }
  }
  return out;
}

// Locate the FE cell containing a part-frame point; returns 8 node ids + trilinear weights.
const OFF = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
export function locate(res, p, ids, wts, o = 0) {
  const { nx, ny, nz, origin, nodeId, solid } = res.mesh;
  const s = res.elementSize, NX = nx + 1, NY = ny + 1;
  const q = rotate(res.R, p);
  const g = [(q[0] - origin[0]) / s, (q[1] - origin[1]) / s, (q[2] - origin[2]) / s];
  let ci = Math.floor(g[0]), cj = Math.floor(g[1]), ck = Math.floor(g[2]);
  const isSolid = (i, j, k) => i >= 0 && j >= 0 && k >= 0 && i < nx && j < ny && k < nz && solid[i + nx * (j + ny * k)];
  if (!isSolid(ci, cj, ck)) {
    let best = null, bd = Infinity;
    for (let dk = -2; dk <= 2; dk++) for (let dj = -2; dj <= 2; dj++) for (let di = -2; di <= 2; di++) {
      const i = ci + di, j = cj + dj, k = ck + dk;
      if (!isSolid(i, j, k)) continue;
      const d = (i + 0.5 - g[0]) ** 2 + (j + 0.5 - g[1]) ** 2 + (k + 0.5 - g[2]) ** 2;
      if (d < bd) { bd = d; best = [i, j, k]; }
    }
    if (!best) { ids.fill(-1, o, o + 8); return false; }
    [ci, cj, ck] = best;
  }
  const fx = Math.min(1, Math.max(0, g[0] - ci)), fy = Math.min(1, Math.max(0, g[1] - cj)), fz = Math.min(1, Math.max(0, g[2] - ck));
  for (let n = 0; n < 8; n++) {
    const [a, b, c] = OFF[n];
    ids[o + n] = nodeId[(ci + a) + NX * ((cj + b) + NY * (ck + c))];
    wts[o + n] = (a ? fx : 1 - fx) * (b ? fy : 1 - fy) * (c ? fz : 1 - fz);
  }
  return true;
}

// For every display vertex, find the 8 FE nodes + trilinear weights that interpolate it.
export function buildInterpolation(model, res) {
  const P = model.sub.positions, nv = P.length / 3;
  const ids = new Int32Array(nv * 8), wts = new Float32Array(nv * 8);
  for (let v = 0; v < nv; v++) locate(res, [P[3 * v], P[3 * v + 1], P[3 * v + 2]], ids, wts, v * 8);
  return { ids, wts, nv };
}

export function interpolateField(interp, field, stride = 1, comp = 0) {
  const { ids, wts, nv } = interp; const out = new Float32Array(nv);
  for (let v = 0; v < nv; v++) {
    if (ids[v * 8] < 0) { out[v] = NaN; continue; }
    let s = 0;
    for (let n = 0; n < 8; n++) s += wts[v * 8 + n] * field[ids[v * 8 + n] * stride + comp];
    out[v] = s;
  }
  return out;
}
