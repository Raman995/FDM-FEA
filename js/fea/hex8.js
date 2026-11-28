// 8-node hexahedron with Wilson-Taylor incompatible (bubble) modes, statically condensed.
// Incompatible modes remove the shear locking of plain trilinear bricks, so bending is
// captured accurately with only 2-3 elements through a wall thickness.
// All elements of a voxel mesh are identical cubes of edge s, so ONE 24x24 stiffness
// matrix (and one stress-recovery operator) serves the whole mesh; each element only
// scales it by its local density factor.
import { invert } from './materials.js';

export const CORNERS = [
  [-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
  [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1],
];

function shapeDeriv(xi, eta, zeta) {
  // dN_i/d(xi,eta,zeta) for the 8 nodes -> [8][3]
  const d = [];
  for (const [a, b, c] of CORNERS) {
    d.push([
      0.125 * a * (1 + b * eta) * (1 + c * zeta),
      0.125 * b * (1 + a * xi) * (1 + c * zeta),
      0.125 * c * (1 + a * xi) * (1 + b * eta),
    ]);
  }
  return d;
}

// Fill B (6 x ncols) given per-"node" spatial derivatives dx[n][3]
function fillB(B, ncols, col0, dx) {
  for (let n = 0; n < dx.length; n++) {
    const [gx, gy, gz] = dx[n];
    const c = col0 + 3 * n;
    B[0 * ncols + c] = gx;
    B[1 * ncols + c + 1] = gy;
    B[2 * ncols + c + 2] = gz;
    B[3 * ncols + c + 1] = gz; B[3 * ncols + c + 2] = gy;
    B[4 * ncols + c] = gz;     B[4 * ncols + c + 2] = gx;
    B[5 * ncols + c] = gy;     B[5 * ncols + c + 1] = gx;
  }
}

// Incompatible modes: P_k = 1 - xi_k^2 applied to each displacement component (9 dofs).
// Organised as 3 pseudo-nodes (one per mode k), each with 3 components -> derivative only along k.
function incompatibleDx(xi, eta, zeta, sc) {
  const nat = [xi, eta, zeta];
  const out = [];
  for (let k = 0; k < 3; k++) {
    const g = [0, 0, 0];
    g[k] = -2 * nat[k] * sc;
    out.push(g);
  }
  return out;
}

function matmulT_C_B(Ba, ca, C, Bb, cb, w, out) {
  // out(ca x cb) += w * Ba^T C Bb
  const CB = new Float64Array(6 * cb);
  for (let i = 0; i < 6; i++) for (let j = 0; j < cb; j++) {
    let s = 0;
    for (let k = 0; k < 6; k++) s += C[i * 6 + k] * Bb[k * cb + j];
    CB[i * cb + j] = s;
  }
  for (let i = 0; i < ca; i++) for (let j = 0; j < cb; j++) {
    let s = 0;
    for (let k = 0; k < 6; k++) s += Ba[k * ca + i] * CB[k * cb + j];
    out[i * cb + j] += w * s;
  }
}

// Returns { K: Float64Array(576), cornerStress: Float64Array(8*6*24), centerStress: Float64Array(6*24) }
// for a cube of edge s with material stiffness C (6x6).
export function buildHexOperators(C, s) {
  const sc = 2 / s; // d(xi)/dx
  const detJ = (s / 2) ** 3;
  const g = 1 / Math.sqrt(3);
  const Kuu = new Float64Array(24 * 24), Kua = new Float64Array(24 * 9), Kaa = new Float64Array(81);
  const Bu = new Float64Array(6 * 24), Ba = new Float64Array(6 * 9);
  for (const xi of [-g, g]) for (const eta of [-g, g]) for (const zeta of [-g, g]) {
    Bu.fill(0); Ba.fill(0);
    fillB(Bu, 24, 0, shapeDeriv(xi, eta, zeta).map(d => d.map(v => v * sc)));
    fillB(Ba, 9, 0, incompatibleDx(xi, eta, zeta, sc));
    matmulT_C_B(Bu, 24, C, Bu, 24, detJ, Kuu);
    matmulT_C_B(Bu, 24, C, Ba, 9, detJ, Kua);
    matmulT_C_B(Ba, 9, C, Ba, 9, detJ, Kaa);
  }
  const KaaInv = invert(Kaa, 9);
  // R = -Kaa^-1 Kau (9 x 24)
  const R = new Float64Array(9 * 24);
  for (let i = 0; i < 9; i++) for (let j = 0; j < 24; j++) {
    let sum = 0;
    for (let k = 0; k < 9; k++) sum += KaaInv[i * 9 + k] * Kua[j * 9 + k];
    R[i * 24 + j] = -sum;
  }
  // K = Kuu + Kua R
  const K = new Float64Array(576);
  for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) {
    let sum = Kuu[i * 24 + j];
    for (let k = 0; k < 9; k++) sum += Kua[i * 9 + k] * R[k * 24 + j];
    K[i * 24 + j] = sum;
  }
  // symmetrize (round-off)
  for (let i = 0; i < 24; i++) for (let j = i + 1; j < 24; j++) {
    const v = 0.5 * (K[i * 24 + j] + K[j * 24 + i]); K[i * 24 + j] = v; K[j * 24 + i] = v;
  }
  const stressAt = (xi, eta, zeta) => {
    Bu.fill(0); Ba.fill(0);
    fillB(Bu, 24, 0, shapeDeriv(xi, eta, zeta).map(d => d.map(v => v * sc)));
    fillB(Ba, 9, 0, incompatibleDx(xi, eta, zeta, sc));
    // Beff = Bu + Ba R ; S = C Beff
    const Beff = new Float64Array(6 * 24);
    for (let i = 0; i < 6; i++) for (let j = 0; j < 24; j++) {
      let sum = Bu[i * 24 + j];
      for (let k = 0; k < 9; k++) sum += Ba[i * 9 + k] * R[k * 24 + j];
      Beff[i * 24 + j] = sum;
    }
    const S = new Float64Array(6 * 24);
    for (let i = 0; i < 6; i++) for (let j = 0; j < 24; j++) {
      let sum = 0;
      for (let k = 0; k < 6; k++) sum += C[i * 6 + k] * Beff[k * 24 + j];
      S[i * 24 + j] = sum;
    }
    return S;
  };
  const cornerStress = new Float64Array(8 * 6 * 24);
  CORNERS.forEach((c, n) => cornerStress.set(stressAt(c[0], c[1], c[2]), n * 144));
  const centerStress = stressAt(0, 0, 0);
  return { K, cornerStress, centerStress };
}
