// STL parsing, frame rotation, voxelisation and voxel-mesh construction.

// Parse binary or ASCII STL -> Float32Array of triangle vertex coordinates (9 per triangle).
export function parseSTL(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length >= 84) {
    const dv = new DataView(buffer instanceof ArrayBuffer ? buffer : bytes.buffer, bytes.byteOffset);
    const n = dv.getUint32(80, true);
    if (84 + n * 50 === bytes.length) {
      const out = new Float32Array(n * 9);
      for (let t = 0; t < n; t++) {
        const o = 84 + t * 50 + 12;
        for (let k = 0; k < 9; k++) out[t * 9 + k] = dv.getFloat32(o + k * 4, true);
      }
      return out;
    }
  }
  const text = new TextDecoder().decode(bytes);
  const re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g;
  const v = [];
  let m;
  while ((m = re.exec(text))) v.push(+m[1], +m[2], +m[3]);
  if (v.length < 9) throw new Error('Could not read STL: no triangles found.');
  return new Float32Array(v.slice(0, v.length - (v.length % 9)));
}

export function writeBinarySTL(tris) {
  const n = tris.length / 9;
  const buf = new ArrayBuffer(84 + n * 50);
  const dv = new DataView(buf);
  dv.setUint32(80, n, true);
  for (let t = 0; t < n; t++) {
    const o = 84 + t * 50;
    const a = tris.subarray(t * 9, t * 9 + 9);
    const ux = a[3] - a[0], uy = a[4] - a[1], uz = a[5] - a[2];
    const vx = a[6] - a[0], vy = a[7] - a[1], vz = a[8] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    dv.setFloat32(o, nx / l, true); dv.setFloat32(o + 4, ny / l, true); dv.setFloat32(o + 8, nz / l, true);
    for (let k = 0; k < 9; k++) dv.setFloat32(o + 12 + k * 4, a[k], true);
  }
  return buf;
}

export function meshVolume(tris) {
  let v = 0;
  for (let t = 0; t < tris.length; t += 9) {
    const ax = tris[t], ay = tris[t + 1], az = tris[t + 2];
    const bx = tris[t + 3], by = tris[t + 4], bz = tris[t + 5];
    const cx = tris[t + 6], cy = tris[t + 7], cz = tris[t + 8];
    v += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  return v / 6;
}

export function bbox(tris) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < tris.length; i += 3) for (let k = 0; k < 3; k++) {
    const v = tris[i + k]; if (v < min[k]) min[k] = v; if (v > max[k]) max[k] = v;
  }
  return { min, max };
}

// Rotation matrix (row-major 3x3) that maps the build direction d (part frame) onto +Z.
export function buildRotation(d) {
  let [x, y, z] = d; const l = Math.hypot(x, y, z) || 1; x /= l; y /= l; z /= l;
  // axis = d x z, angle = acos(d . z)
  const c = z; // cos
  const ax = y, ay = -x; // (x,y,z) x (0,0,1) = (y, -x, 0)
  const sn = Math.hypot(ax, ay);
  if (sn < 1e-12) return c > 0 ? [1, 0, 0, 0, 1, 0, 0, 0, 1] : [1, 0, 0, 0, -1, 0, 0, 0, -1];
  const kx = ax / sn, ky = ay / sn, kz = 0, s = sn, t = 1 - c;
  return [
    t * kx * kx + c, t * kx * ky - s * kz, t * kx * kz + s * ky,
    t * kx * ky + s * kz, t * ky * ky + c, t * ky * kz - s * kx,
    t * kx * kz - s * ky, t * ky * kz + s * kx, t * kz * kz + c,
  ];
}
export function rotate(R, v) {
  return [R[0] * v[0] + R[1] * v[1] + R[2] * v[2], R[3] * v[0] + R[4] * v[1] + R[5] * v[2], R[6] * v[0] + R[7] * v[1] + R[8] * v[2]];
}
export function rotateT(R, v) {
  return [R[0] * v[0] + R[3] * v[1] + R[6] * v[2], R[1] * v[0] + R[4] * v[1] + R[7] * v[2], R[2] * v[0] + R[5] * v[1] + R[8] * v[2]];
}

// Voxelise a closed triangle mesh in the build frame using ray casting along z with
// signed crossings (winding number), which also handles overlapping bodies.
// Returns grid { nx, ny, nz, s, origin:[x,y,z] (build frame), solid: Uint8Array }.
export function voxelize(trisPart, R, s, maxCells = 6e7) {
  const n = trisPart.length / 9;
  const T = new Float64Array(trisPart.length);
  for (let i = 0; i < trisPart.length; i += 3) {
    const q = rotate(R, [trisPart[i], trisPart[i + 1], trisPart[i + 2]]);
    T[i] = q[0]; T[i + 1] = q[1]; T[i + 2] = q[2];
  }
  const bb = bbox(T);
  const origin = [bb.min[0] - s, bb.min[1] - s, bb.min[2] - s];
  const nx = Math.ceil((bb.max[0] - bb.min[0]) / s) + 2;
  const ny = Math.ceil((bb.max[1] - bb.min[1]) / s) + 2;
  const nz = Math.ceil((bb.max[2] - bb.min[2]) / s) + 2;
  if (nx * ny * nz > maxCells) throw new Error(`Voxel grid too large (${nx}x${ny}x${nz}). Use a coarser mesh.`);
  // Tiny irrational jitter keeps rays off triangle edges/vertices of grid-aligned CAD faces.
  const jx = s * 1.37e-4, jy = s * 2.71e-4;
  const cross = new Array(nx * ny);
  for (let t = 0; t < n; t++) {
    const o = t * 9;
    const ax = T[o], ay = T[o + 1], az = T[o + 2];
    const bx = T[o + 3], by = T[o + 4], bz = T[o + 5];
    const cx = T[o + 6], cy = T[o + 7], cz = T[o + 8];
    const area2 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax); // signed, = normal z * 2A
    if (Math.abs(area2) < 1e-14) continue;
    const sign = area2 > 0 ? 1 : -1; // normal pointing +z => leaving solid going up
    const i0 = Math.max(0, Math.floor((Math.min(ax, bx, cx) - origin[0] - jx) / s - 0.5));
    const i1 = Math.min(nx - 1, Math.ceil((Math.max(ax, bx, cx) - origin[0] - jx) / s - 0.5));
    const j0 = Math.max(0, Math.floor((Math.min(ay, by, cy) - origin[1] - jy) / s - 0.5));
    const j1 = Math.min(ny - 1, Math.ceil((Math.max(ay, by, cy) - origin[1] - jy) / s - 0.5));
    for (let j = j0; j <= j1; j++) {
      const py = origin[1] + (j + 0.5) * s + jy;
      for (let i = i0; i <= i1; i++) {
        const px = origin[0] + (i + 0.5) * s + jx;
        // barycentric
        const w0 = ((bx - px) * (cy - py) - (by - py) * (cx - px)) / area2;
        const w1 = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) / area2;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * az + w1 * bz + w2 * cz;
        const idx = i + nx * j;
        (cross[idx] || (cross[idx] = [])).push(z, sign);
      }
    }
  }
  const solid = new Uint8Array(nx * ny * nz);
  for (let idx = 0; idx < cross.length; idx++) {
    const c = cross[idx]; if (!c) continue;
    const m = c.length / 2;
    const ord = Array.from({ length: m }, (_, k) => k).sort((a, b) => c[2 * a] - c[2 * b]);
    let wind = 0, p = 0;
    for (let k = 0; k < nz; k++) {
      const zc = origin[2] + (k + 0.5) * s;
      while (p < m && c[2 * ord[p]] < zc) { wind -= c[2 * ord[p] + 1]; p++; }
      if (wind > 0) solid[idx + nx * ny * k] = 1;
    }
  }
  return { nx, ny, nz, s, origin, solid };
}

// Keep only the largest face-connected (6-neighbour) component. Returns removed cell count.
export function keepLargestComponent(grid) {
  const { nx, ny, nz, solid } = grid;
  const label = new Int32Array(solid.length);
  const stack = new Int32Array(solid.length);
  let best = 0, bestSize = 0, cur = 0, total = 0;
  const sizes = [0];
  for (let start = 0; start < solid.length; start++) {
    if (!solid[start] || label[start]) continue;
    cur++; let sp = 0, size = 0; stack[sp++] = start; label[start] = cur;
    while (sp) {
      const c = stack[--sp]; size++;
      const i = c % nx, j = ((c / nx) | 0) % ny, k = (c / (nx * ny)) | 0;
      const nb = [i > 0 ? c - 1 : -1, i < nx - 1 ? c + 1 : -1, j > 0 ? c - nx : -1, j < ny - 1 ? c + nx : -1,
        k > 0 ? c - nx * ny : -1, k < nz - 1 ? c + nx * ny : -1];
      for (const q of nb) if (q >= 0 && solid[q] && !label[q]) { label[q] = cur; stack[sp++] = q; }
    }
    sizes.push(size); total += size;
    if (size > bestSize) { bestSize = size; best = cur; }
  }
  let removed = 0;
  for (let c = 0; c < solid.length; c++) if (solid[c] && label[c] !== best) { solid[c] = 0; removed++; }
  return { removed, components: cur };
}

// Chamfer (3-4-ish) distance transform in the layer plane, per layer, in cell units:
// distance from a solid cell centre to the nearest empty cell centre.
function inPlaneDistance(grid) {
  const { nx, ny, nz, solid } = grid;
  const D = new Float32Array(solid.length);
  const INF = 1e9, a = 1, b = Math.SQRT2;
  for (let k = 0; k < nz; k++) {
    const off = k * nx * ny;
    for (let c = 0; c < nx * ny; c++) D[off + c] = solid[off + c] ? INF : 0;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const c = off + i + nx * j; if (!D[c]) continue;
      let v = D[c];
      if (i > 0) v = Math.min(v, D[c - 1] + a);
      if (j > 0) { v = Math.min(v, D[c - nx] + a); if (i > 0) v = Math.min(v, D[c - nx - 1] + b); if (i < nx - 1) v = Math.min(v, D[c - nx + 1] + b); }
      D[c] = v;
    }
    for (let j = ny - 1; j >= 0; j--) for (let i = nx - 1; i >= 0; i--) {
      const c = off + i + nx * j; if (!D[c]) continue;
      let v = D[c];
      if (i < nx - 1) v = Math.min(v, D[c + 1] + a);
      if (j < ny - 1) { v = Math.min(v, D[c + nx] + a); if (i < nx - 1) v = Math.min(v, D[c + nx + 1] + b); if (i > 0) v = Math.min(v, D[c + nx - 1] + b); }
      D[c] = v;
    }
  }
  return D;
}
function verticalDistance(grid) {
  const { nx, ny, nz, solid } = grid;
  const D = new Float32Array(solid.length);
  const L = nx * ny;
  for (let c = 0; c < L; c++) {
    let d = 0;
    for (let k = 0; k < nz; k++) { const q = c + L * k; d = solid[q] ? d + 1 : 0; D[q] = d; }
    d = 0;
    for (let k = nz - 1; k >= 0; k--) { const q = c + L * k; d = solid[q] ? d + 1 : 0; if (d < D[q]) D[q] = d; }
  }
  return D;
}

// Build the finite-element mesh from a voxel grid.
// mat supplies wallThickness, skinThickness, infill, nE, nS.
export function buildMesh(grid, mat) {
  const { nx, ny, nz, s, origin, solid } = grid;
  const NX = nx + 1, NY = ny + 1;
  const nodeId = new Int32Array(NX * NY * (nz + 1)).fill(-1);
  let ne = 0;
  for (let c = 0; c < solid.length; c++) if (solid[c]) ne++;
  const elemCell = new Int32Array(ne);
  const conn = new Int32Array(ne * 8);
  let nn = 0, e = 0;
  const cornerOff = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const c = i + nx * (j + ny * k);
    if (!solid[c]) continue;
    elemCell[e] = c;
    for (let n = 0; n < 8; n++) {
      const g = (i + cornerOff[n][0]) + NX * ((j + cornerOff[n][1]) + NY * (k + cornerOff[n][2]));
      if (nodeId[g] < 0) nodeId[g] = nn++;
      conn[e * 8 + n] = nodeId[g];
    }
    e++;
  }
  const coords = new Float64Array(nn * 3); // build frame
  const nodeGrid = new Int32Array(nn * 3);
  for (let g = 0; g < nodeId.length; g++) {
    const id = nodeId[g]; if (id < 0) continue;
    const i = g % NX, j = ((g / NX) | 0) % NY, k = (g / (NX * NY)) | 0;
    nodeGrid[id * 3] = i; nodeGrid[id * 3 + 1] = j; nodeGrid[id * 3 + 2] = k;
    coords[id * 3] = origin[0] + i * s; coords[id * 3 + 1] = origin[1] + j * s; coords[id * 3 + 2] = origin[2] + k * s;
  }
  // Boundary faces (for display) and boundary nodes.
  const boundary = new Uint8Array(nn);
  const faces = []; // quads: 4 node ids, outward ordering
  const at = (i, j, k) => (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) ? 0 : solid[i + nx * (j + ny * k)];
  const faceDefs = [
    [[-1, 0, 0], [0, 4, 7, 3]], [[1, 0, 0], [1, 2, 6, 5]],
    [[0, -1, 0], [0, 1, 5, 4]], [[0, 1, 0], [3, 7, 6, 2]],
    [[0, 0, -1], [0, 3, 2, 1]], [[0, 0, 1], [4, 5, 6, 7]],
  ];
  for (let q = 0; q < ne; q++) {
    const c = elemCell[q];
    const i = c % nx, j = ((c / nx) | 0) % ny, k = (c / (nx * ny)) | 0;
    for (const [d, f] of faceDefs) {
      if (at(i + d[0], j + d[1], k + d[2])) continue;
      for (const n of f) { const id = conn[q * 8 + n]; boundary[id] = 1; faces.push(id); }
    }
  }
  // Shell (walls + top/bottom skins) fraction per element, giving homogenised
  // stiffness / strength / density factors relative to solid extrusion.
  const Dxy = inPlaneDistance(grid), Dz = verticalDistance(grid);
  const alphaE = new Float64Array(ne), alphaS = new Float64Array(ne), alphaRho = new Float64Array(ne), shell = new Float32Array(ne);
  const rho = mat.infill;
  const infE = Math.pow(rho, mat.nE), infS = Math.pow(rho, mat.nS);
  for (let q = 0; q < ne; q++) {
    const c = elemCell[q];
    const fxy = Math.min(1, Math.max(0, (mat.wallThickness - (Dxy[c] - 1) * s) / s));
    const fz = Math.min(1, Math.max(0, (mat.skinThickness - (Dz[c] - 1) * s) / s));
    const f = rho >= 0.999 ? 1 : Math.max(fxy, fz);
    shell[q] = f;
    alphaE[q] = Math.max(1e-4, f + (1 - f) * infE);
    alphaS[q] = Math.max(1e-4, f + (1 - f) * infS);
    alphaRho[q] = f + (1 - f) * rho;
  }
  return { ne, nn, conn, coords, nodeGrid, nodeId, boundary, faces: Int32Array.from(faces), elemCell, alphaE, alphaS, alphaRho, shell, grid };
}
