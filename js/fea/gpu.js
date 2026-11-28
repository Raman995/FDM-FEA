// WebGPU solver: multigrid-preconditioned conjugate gradient running entirely on the GPU in
// single precision. It reuses the multigrid hierarchy built on the CPU (multigrid.js) and runs
// the same V-cycle: Chebyshev smoothing, restriction, prolongation and a dense coarsest solve.
// Element matrix-vector products are node-centric gathers (no float atomics needed). The CPU
// then polishes the result to double precision (solver.js, solveStaticAsync).

import { lambdaMax } from './multigrid.js';

const WG = 64;
const S_RZ = 0, S_PQ = 1, S_RR = 2, S_RZN = 3, S_ALPHA = 4, S_BETA = 5;

const SHADERS = {
  // y = A x for one level, one thread per node (3 rows). topo: [adjPtr(nn+1) | adj (e*8+local)],
  // elem: 10 u32 per element: 8 node ids, pool offset, bitcast(scale).
  matvec: `
struct P { nn: u32, fine: u32, _a: u32, _b: u32 };
@group(0) @binding(0) var<uniform> prm: P;
@group(0) @binding(1) var<storage, read> topo: array<u32>;
@group(0) @binding(2) var<storage, read> elem: array<u32>;
@group(0) @binding(3) var<storage, read> pool: array<f32>;
@group(0) @binding(4) var<storage, read> x: array<f32>;
@group(0) @binding(5) var<storage, read_write> y: array<f32>;
@group(0) @binding(6) var<storage, read> aux: array<f32>;
@group(0) @binding(7) var<storage, read> mask: array<f32>;
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let n = g.x; if (n >= prm.nn) { return; }
  var a0 = 0.0; var a1 = 0.0; var a2 = 0.0;
  for (var k = topo[n]; k < topo[n + 1u]; k++) {
    let v = topo[prm.nn + 1u + k]; let e = v >> 3u; let l = v & 7u;
    let eb = e * 10u; let base = elem[eb + 8u] + l * 72u; let s = bitcast<f32>(elem[eb + 9u]);
    var s0 = 0.0; var s1 = 0.0; var s2 = 0.0;
    for (var m = 0u; m < 8u; m++) {
      let d = elem[eb + m] * 3u; let x0 = x[d]; let x1 = x[d + 1u]; let x2 = x[d + 2u];
      let j = base + m * 3u;
      s0 += pool[j] * x0 + pool[j + 1u] * x1 + pool[j + 2u] * x2;
      s1 += pool[j + 24u] * x0 + pool[j + 25u] * x1 + pool[j + 26u] * x2;
      s2 += pool[j + 48u] * x0 + pool[j + 49u] * x1 + pool[j + 50u] * x2;
    }
    a0 += s * s0; a1 += s * s1; a2 += s * s2;
  }
  let d = n * 3u;
  if (prm.fine == 1u) {
    let pi = aux[n];
    if (pi >= 0.0) {
      let pb = prm.nn + u32(pi) * 9u; let x0 = x[d]; let x1 = x[d + 1u]; let x2 = x[d + 2u];
      a0 += aux[pb] * x0 + aux[pb + 1u] * x1 + aux[pb + 2u] * x2;
      a1 += aux[pb + 3u] * x0 + aux[pb + 4u] * x1 + aux[pb + 5u] * x2;
      a2 += aux[pb + 6u] * x0 + aux[pb + 7u] * x1 + aux[pb + 8u] * x2;
    }
  }
  y[d] = a0 * mask[d]; y[d + 1u] = a1 * mask[d + 1u]; y[d + 2u] = a2 * mask[d + 2u];
}`,
  // Chebyshev start with x = 0: r = b, d = c * Dinv * b, x = d
  cheb0: `
struct P { n: u32, c: f32, _a: u32, _b: u32 };
@group(0) @binding(0) var<uniform> prm: P;
@group(0) @binding(1) var<storage, read> b: array<f32>;
@group(0) @binding(2) var<storage, read> dinv: array<f32>;
@group(0) @binding(3) var<storage, read_write> r: array<f32>;
@group(0) @binding(4) var<storage, read_write> d: array<f32>;
@group(0) @binding(5) var<storage, read_write> x: array<f32>;
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; if (i >= prm.n) { return; }
  let bi = b[i]; r[i] = bi; let di = prm.c * dinv[i] * bi; d[i] = di; x[i] = di;
}`,
  // Chebyshev start with a given x: r = b - t, d = c * Dinv * r, x += d
  cheb1: `
struct P { n: u32, c: f32, _a: u32, _b: u32 };
@group(0) @binding(0) var<uniform> prm: P;
@group(0) @binding(1) var<storage, read> b: array<f32>;
@group(0) @binding(2) var<storage, read> dinv: array<f32>;
@group(0) @binding(3) var<storage, read_write> r: array<f32>;
@group(0) @binding(4) var<storage, read_write> d: array<f32>;
@group(0) @binding(5) var<storage, read_write> x: array<f32>;
@group(0) @binding(6) var<storage, read> t: array<f32>;
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; if (i >= prm.n) { return; }
  let ri = b[i] - t[i]; r[i] = ri; let di = prm.c * dinv[i] * ri; d[i] = di; x[i] += di;
}`,
  // Chebyshev step: r -= t; d = c1 d + c2 Dinv r; x += d
  chebStep: `
struct P { n: u32, c1: f32, c2: f32, _b: u32 };
@group(0) @binding(0) var<uniform> prm: P;
@group(0) @binding(1) var<storage, read> t: array<f32>;
@group(0) @binding(2) var<storage, read> dinv: array<f32>;
@group(0) @binding(3) var<storage, read_write> r: array<f32>;
@group(0) @binding(4) var<storage, read_write> d: array<f32>;
@group(0) @binding(5) var<storage, read_write> x: array<f32>;
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; if (i >= prm.n) { return; }
  let ri = r[i] - t[i]; r[i] = ri; let di = prm.c1 * d[i] + prm.c2 * dinv[i] * ri; d[i] = di; x[i] += di;
}`,
  // r = b - t
  resid: `
struct P { n: u32, _a: u32, _b: u32, _c: u32 };
@group(0) @binding(0) var<uniform> prm: P;
@group(0) @binding(1) var<storage, read> b: array<f32>;
@group(0) @binding(2) var<storage, read> t: array<f32>;
@group(0) @binding(3) var<storage, read_write> r: array<f32>;
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; if (i >= prm.n) { return; }
  r[i] = b[i] - t[i];
}`,
  // gather transfer: out[node] (=|+=) sum w * inp[src]; csr: [ptr(nn+1) | idx]
  transfer: `
struct P { nn: u32, add: u32, _b: u32, _c: u32 };
@group(0) @binding(0) var<uniform> prm: P;
@group(0) @binding(1) var<storage, read> csr: array<u32>;
@group(0) @binding(2) var<storage, read> w: array<f32>;
@group(0) @binding(3) var<storage, read> inp: array<f32>;
@group(0) @binding(4) var<storage, read> mask: array<f32>;
@group(0) @binding(5) var<storage, read_write> out: array<f32>;
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let n = g.x; if (n >= prm.nn) { return; }
  var a0 = 0.0; var a1 = 0.0; var a2 = 0.0;
  for (var k = csr[n]; k < csr[n + 1u]; k++) {
    let s = csr[prm.nn + 1u + k] * 3u; let wk = w[k];
    a0 += wk * inp[s]; a1 += wk * inp[s + 1u]; a2 += wk * inp[s + 2u];
  }
  let d = n * 3u;
  if (prm.add == 1u) { out[d] += a0 * mask[d]; out[d + 1u] += a1 * mask[d + 1u]; out[d + 2u] += a2 * mask[d + 2u]; }
  else { out[d] = a0; out[d + 1u] = a1; out[d + 2u] = a2; }
}`,
  // x = Ainv b (coarsest level)
  dense: `
struct P { n: u32, _a: u32, _b: u32, _c: u32 };
@group(0) @binding(0) var<uniform> prm: P;
@group(0) @binding(1) var<storage, read> A: array<f32>;
@group(0) @binding(2) var<storage, read> b: array<f32>;
@group(0) @binding(3) var<storage, read_write> x: array<f32>;
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; if (i >= prm.n) { return; }
  var s = 0.0; let o = i * prm.n;
  for (var j = 0u; j < prm.n; j++) { s += A[o + j] * b[j]; }
  x[i] = s;
}`,
  dotPartial: `
struct P { n: u32, _a: u32, _b: u32, _c: u32 };
@group(0) @binding(0) var<uniform> prm: P;
@group(0) @binding(1) var<storage, read> a: array<f32>;
@group(0) @binding(2) var<storage, read> b: array<f32>;
@group(0) @binding(3) var<storage, read_write> part: array<f32>;
var<workgroup> sh: array<f32, 256>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) g: vec3<u32>, @builtin(local_invocation_id) l: vec3<u32>, @builtin(workgroup_id) w: vec3<u32>) {
  var v = 0.0; if (g.x < prm.n) { v = a[g.x] * b[g.x]; }
  sh[l.x] = v; workgroupBarrier();
  for (var s = 128u; s > 0u; s >>= 1u) { if (l.x < s) { sh[l.x] += sh[l.x + s]; } workgroupBarrier(); }
  if (l.x == 0u) { part[w.x] = sh[0]; }
}`,
  dotFinal: `
struct P { np: u32, slot: u32, _b: u32, _c: u32 };
@group(0) @binding(0) var<uniform> prm: P;
@group(0) @binding(1) var<storage, read> part: array<f32>;
@group(0) @binding(2) var<storage, read_write> scal: array<f32>;
var<workgroup> sh: array<f32, 256>;
@compute @workgroup_size(256) fn main(@builtin(local_invocation_id) l: vec3<u32>) {
  var v = 0.0;
  for (var i = l.x; i < prm.np; i += 256u) { v += part[i]; }
  sh[l.x] = v; workgroupBarrier();
  for (var s = 128u; s > 0u; s >>= 1u) { if (l.x < s) { sh[l.x] += sh[l.x + s]; } workgroupBarrier(); }
  if (l.x == 0u) { scal[prm.slot] = sh[0]; }
}`,
  // op 0: alpha = rz / pq; op 1: beta = rzn / rz, rz = rzn
  scalar: `
struct P { op: u32, _a: u32, _b: u32, _c: u32 };
@group(0) @binding(0) var<uniform> prm: P;
@group(0) @binding(1) var<storage, read_write> s: array<f32>;
@compute @workgroup_size(1) fn main() {
  if (prm.op == 0u) { if (s[${S_PQ}] > 0.0) { s[${S_ALPHA}] = s[${S_RZ}] / s[${S_PQ}]; } else { s[${S_ALPHA}] = 0.0; } }
  else { if (s[${S_RZ}] != 0.0) { s[${S_BETA}] = s[${S_RZN}] / s[${S_RZ}]; } else { s[${S_BETA}] = 0.0; } s[${S_RZ}] = s[${S_RZN}]; }
}`,
  // x += alpha p; r -= alpha q
  update: `
struct P { n: u32, _a: u32, _b: u32, _c: u32 };
@group(0) @binding(0) var<uniform> prm: P;
@group(0) @binding(1) var<storage, read> s: array<f32>;
@group(0) @binding(2) var<storage, read> p: array<f32>;
@group(0) @binding(3) var<storage, read> q: array<f32>;
@group(0) @binding(4) var<storage, read_write> x: array<f32>;
@group(0) @binding(5) var<storage, read_write> r: array<f32>;
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; if (i >= prm.n) { return; }
  let a = s[${S_ALPHA}]; x[i] += a * p[i]; r[i] -= a * q[i];
}`,
  // p = z + beta p
  direction: `
struct P { n: u32, _a: u32, _b: u32, _c: u32 };
@group(0) @binding(0) var<uniform> prm: P;
@group(0) @binding(1) var<storage, read> s: array<f32>;
@group(0) @binding(2) var<storage, read> z: array<f32>;
@group(0) @binding(3) var<storage, read_write> p: array<f32>;
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; if (i >= prm.n) { return; }
  p[i] = z[i] + s[${S_BETA}] * p[i];
}`,
};

let devicePromise = null;
async function getDevice() {
  if (!devicePromise) devicePromise = (async () => {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return null;
    const lim = adapter.limits;
    const device = await adapter.requestDevice({ requiredLimits: {
      maxStorageBufferBindingSize: lim.maxStorageBufferBindingSize, maxBufferSize: lim.maxBufferSize,
      maxStorageBuffersPerShaderStage: Math.min(8, lim.maxStorageBuffersPerShaderStage),
    } });
    const info = adapter.info || {};
    const name = [info.vendor, info.architecture || info.description].filter(Boolean).join(' ') || 'WebGPU';
    device.lost.then(() => { devicePromise = null; });
    return { device, name, fallback: !!(info.isFallbackAdapter || adapter.isFallbackAdapter) };
  })().catch(() => null);
  return devicePromise;
}

// Inverse of the coarsest level matrix from its Cholesky factor (lower triangle of L).
function choleskyInverse({ n, L }) {
  const Li = new Float64Array(n * n);
  for (let j = 0; j < n; j++) {
    Li[j * n + j] = 1 / L[j * n + j];
    for (let i = j + 1; i < n; i++) {
      let s = 0; for (let k = j; k < i; k++) s += L[i * n + k] * Li[k * n + j];
      Li[i * n + j] = -s / L[i * n + i];
    }
  }
  const A = new Float32Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j <= i; j++) {
    let s = 0; for (let k = i; k < n; k++) s += Li[k * n + i] * Li[k * n + j];
    A[i * n + j] = s; A[j * n + i] = s;
  }
  return A;
}

// Run MG-PCG on the GPU. S: the CPU solver setup (solver.js). Returns { x (Float64Array), iterations, residual, adapter } or null.
// Set up the GPU solver for this problem. Returns { solve(rhs, tol, onProgress) -> {x, iterations, residual}, destroy, adapter } or null.
export async function createGpuSolver(S) {
  const dev = await getDevice();
  if (!dev) return null;
  // A software (CPU-emulated) adapter is slower than the CPU solver itself.
  if (dev.fallback && !globalThis.FDMFEA_ALLOW_SOFTWARE_GPU) throw new Error('only a software (CPU-emulated) WebGPU adapter is available');
  const { device } = dev;
  const { mg, ndof, fixedDof, penalties, kpen } = S;
  const levels = mg.levels, nl = levels.length, deg = mg.degree;
  const buffers = [];
  const U = GPUBufferUsage;
  const mk = (data, usage = U.STORAGE) => {
    const size = Math.max(16, Math.ceil(data.byteLength / 4) * 4);
    const buf = device.createBuffer({ size, usage: usage | U.COPY_DST, mappedAtCreation: true });
    new data.constructor(buf.getMappedRange(0, Math.ceil(data.byteLength / data.BYTES_PER_ELEMENT) * data.BYTES_PER_ELEMENT)).set(data);
    buf.unmap(); buffers.push(buf); return buf;
  };
  const vec = n => { const buf = device.createBuffer({ size: Math.max(16, 4 * n), usage: U.STORAGE | U.COPY_SRC | U.COPY_DST }); buffers.push(buf); return buf; };
  const uni = (vals) => { // 4 x 32-bit: [u32|f32 ...] given as [{u}|{f}]
    const ab = new ArrayBuffer(16), dv = new DataView(ab);
    vals.forEach((v, i) => typeof v === 'object' ? dv.setFloat32(4 * i, v.f, true) : dv.setUint32(4 * i, v, true));
    const buf = device.createBuffer({ size: 16, usage: U.UNIFORM | U.COPY_DST });
    device.queue.writeBuffer(buf, 0, ab); buffers.push(buf); return buf;
  };
  try {
    const pipes = {};
    for (const [k, code] of Object.entries(SHADERS)) {
      const module = device.createShaderModule({ code });
      pipes[k] = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } });
    }
    const bind = (pipe, list) => device.createBindGroup({ layout: pipes[pipe].getBindGroupLayout(0), entries: list.map((buffer, binding) => ({ binding, resource: { buffer } })) });
    const cmds = []; // recorded ops: { pipe, bg, n } dispatches
    const op = (pipe, list, threads, wg = WG) => ({ pipe, bg: bind(pipe, list), groups: Math.ceil(threads / wg) });

    // ---- upload levels ----
    const G = levels.map((L, l) => {
      const nn = L.nn, n = 3 * nn;
      const cnt = new Uint32Array(nn + 1);
      for (let i = 0; i < L.ne * 8; i++) cnt[L.conn[i] + 1]++;
      for (let i = 0; i < nn; i++) cnt[i + 1] += cnt[i];
      const topo = new Uint32Array(nn + 1 + L.ne * 8); topo.set(cnt);
      const fill = cnt.slice(0, nn);
      for (let e = 0; e < L.ne; e++) for (let m = 0; m < 8; m++) { const id = L.conn[e * 8 + m]; topo[nn + 1 + fill[id]++] = e * 8 + m; }
      const elem = new Uint32Array(L.ne * 10), f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
      for (let e = 0; e < L.ne; e++) {
        for (let m = 0; m < 8; m++) elem[e * 10 + m] = L.conn[e * 8 + m];
        elem[e * 10 + 8] = L.off[e]; f32[0] = L.sc[e]; elem[e * 10 + 9] = u32[0];
      }
      const mask = new Float32Array(n).fill(1);
      let aux = new Float32Array(1).fill(-1);
      if (l === 0) {
        for (let i = 0; i < n; i++) if (fixedDof[i]) mask[i] = 0;
        const idx = new Map();
        for (const p of penalties) if (!idx.has(p.node)) idx.set(p.node, idx.size);
        aux = new Float32Array(nn + 9 * idx.size).fill(0);
        for (let i = 0; i < nn; i++) aux[i] = idx.has(i) ? idx.get(i) : -1;
        for (const p of penalties) { const o = nn + 9 * idx.get(p.node); for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) aux[o + 3 * r + c] += kpen * p.n[r] * p.n[c]; }
      }
      return {
        nn, n, topo: mk(topo), elem: mk(elem), pool: mk(Float32Array.from(L.pool)), mask: mk(mask), aux: mk(aux), dinv: mk(Float32Array.from(L.Dinv)),
        x: vec(n), b: vec(n), r: vec(n), d: vec(n), t: vec(n), mv: uni([nn, l === 0 ? 1 : 0, 0, 0]), un: uni([n, 0, 0, 0]),
      };
    });
    // transfers between level l (fine) and l+1 (coarse)
    for (let l = 0; l + 1 < nl; l++) {
      const F = levels[l], C = levels[l + 1], P = C.P;
      const pro = new Uint32Array(F.nn + 1 + P.idx.length); pro.set(P.ptr); pro.set(P.idx, F.nn + 1);
      // transpose
      const cnt = new Uint32Array(C.nn + 1);
      for (let k = 0; k < P.idx.length; k++) cnt[P.idx[k] + 1]++;
      for (let i = 0; i < C.nn; i++) cnt[i + 1] += cnt[i];
      const res = new Uint32Array(C.nn + 1 + P.idx.length); res.set(cnt);
      const rw = new Float32Array(P.idx.length), fill = cnt.slice(0, C.nn);
      for (let f = 0; f < F.nn; f++) for (let k = P.ptr[f]; k < P.ptr[f + 1]; k++) { const c = P.idx[k], at = fill[c]++; res[C.nn + 1 + at] = f; rw[at] = P.w[k]; }
      G[l].pro = mk(pro); G[l].prow = mk(Float32Array.from(P.w)); G[l + 1].res = mk(res); G[l + 1].resw = mk(rw);
      G[l].proU = uni([F.nn, 1, 0, 0]); G[l + 1].resU = uni([C.nn, 0, 0, 0]);
    }
    // coarsest solve
    const Lc = levels[nl - 1], Gc = G[nl - 1];
    if (Lc.chol && Lc.chol.n <= 2400) { Gc.ainv = mk(choleskyInverse(Lc.chol)); }
    else if (!Lc.lmax) Lc.lmax = lambdaMax(3 * Lc.nn, Lc.apply, Lc.Dinv);
    // Chebyshev coefficients per level
    const cheb = (L, steps) => {
      const lmax = 1.1 * L.lmax, lmin = 0.1 * L.lmax, theta = (lmax + lmin) / 2, delta = (lmax - lmin) / 2, sigma = theta / delta;
      let rho = 1 / sigma; const out = [];
      for (let k = 1; k < steps; k++) { const rhoN = 1 / (2 * sigma - rho); out.push([rhoN * rho, 2 * rhoN / delta]); rho = rhoN; }
      return { c: 1 / theta, steps: out };
    };
    // ---- record one V-cycle (b = G[0].b, x = G[0].x) ----
    const V = [];
    const smooth = (l, steps, zeroStart) => {
      const L = levels[l], g = G[l], cf = cheb(L, steps);
      if (zeroStart) V.push(op('cheb0', [uni([g.n, { f: cf.c }, 0, 0]), g.b, g.dinv, g.r, g.d, g.x], g.n));
      else {
        V.push(op('matvec', [g.mv, g.topo, g.elem, g.pool, g.x, g.t, g.aux, g.mask], g.nn));
        V.push(op('cheb1', [uni([g.n, { f: cf.c }, 0, 0]), g.b, g.dinv, g.r, g.d, g.x, g.t], g.n));
      }
      for (const [c1, c2] of cf.steps) {
        V.push(op('matvec', [g.mv, g.topo, g.elem, g.pool, g.d, g.t, g.aux, g.mask], g.nn));
        V.push(op('chebStep', [uni([g.n, { f: c1 }, { f: c2 }, 0]), g.t, g.dinv, g.r, g.d, g.x], g.n));
      }
    };
    const recordV = l => {
      const g = G[l];
      if (l === nl - 1) {
        if (g.ainv) V.push(op('dense', [g.un, g.ainv, g.b, g.x], g.n));
        else smooth(l, 30, true);
        return;
      }
      smooth(l, deg, true);
      V.push(op('matvec', [g.mv, g.topo, g.elem, g.pool, g.x, g.t, g.aux, g.mask], g.nn));
      V.push(op('resid', [g.un, g.b, g.t, g.r], g.n));
      const c = G[l + 1];
      V.push(op('transfer', [c.resU, c.res, c.resw, g.r, c.mask, c.b], c.nn));
      recordV(l + 1);
      V.push(op('transfer', [g.proU, g.pro, g.prow, c.x, g.mask, g.x], g.nn));
      smooth(l, deg, false);
    };
    // PCG vectors: R is the fine level's b, Z its x
    const g0 = G[0], n = ndof;
    const X = vec(n), Pv = vec(n), Q = vec(n), R = g0.b, Z = g0.x;
    const scal = vec(8), np = Math.ceil(n / 256), part = vec(np);
    const stage = device.createBuffer({ size: 32, usage: U.MAP_READ | U.COPY_DST }); buffers.push(stage);
    const dot = (a, bb, slot) => [op('dotPartial', [g0.un, a, bb, part], n, 256), { pipe: 'dotFinal', bg: bind('dotFinal', [uni([np, slot, 0, 0]), part, scal]), groups: 1 }];
    recordV(0);
    const init = [...V, ...dot(R, Z, S_RZ)];
    const iter = [
      op('matvec', [g0.mv, g0.topo, g0.elem, g0.pool, Pv, Q, g0.aux, g0.mask], g0.nn),
      ...dot(Pv, Q, S_PQ),
      { pipe: 'scalar', bg: bind('scalar', [uni([0, 0, 0, 0]), scal]), groups: 1 },
      op('update', [g0.un, scal, Pv, Q, X, R], n),
      ...dot(R, R, S_RR),
      ...V,
      ...dot(R, Z, S_RZN),
      { pipe: 'scalar', bg: bind('scalar', [uni([1, 0, 0, 0]), scal]), groups: 1 },
      op('direction', [g0.un, scal, Z, Pv], n),
    ];
    const run = (enc, list) => {
      const pass = enc.beginComputePass();
      for (const c of list) { pass.setPipeline(pipes[c.pipe]); pass.setBindGroup(0, c.bg); pass.dispatchWorkgroups(c.groups); }
      pass.end();
    };
    // Solve A x = rhs (fixed DOFs of rhs must be zero). rhs is scaled to unit norm for f32 safety.
    const solve = async (rhs, tol, onProgress = () => {}, maxIter = 200) => {
      let bnorm = 0; for (let i = 0; i < n; i++) bnorm += rhs[i] * rhs[i]; bnorm = Math.sqrt(bnorm);
      if (!(bnorm > 0)) return { x: new Float64Array(n), iterations: 0, residual: 0 };
      const b32 = new Float32Array(n); for (let i = 0; i < n; i++) b32[i] = rhs[i] / bnorm;
      device.queue.writeBuffer(R, 0, b32);
      let enc = device.createCommandEncoder();
      enc.clearBuffer(X);
      run(enc, init);
      enc.copyBufferToBuffer(Z, 0, Pv, 0, 4 * n);
      device.queue.submit([enc.finish()]);
      let it = 0, rel = 1, best = Infinity, bestIt = 0;
      const batch = 3;
      while (it < maxIter) {
        enc = device.createCommandEncoder();
        for (let k = 0; k < batch; k++) run(enc, iter);
        enc.copyBufferToBuffer(scal, 0, stage, 0, 32);
        device.queue.submit([enc.finish()]);
        it += batch;
        await stage.mapAsync(GPUMapMode.READ);
        const sv = new Float32Array(stage.getMappedRange().slice(0));
        stage.unmap();
        rel = Math.sqrt(Math.max(0, sv[S_RR]));
        if (!Number.isFinite(rel)) throw new Error('GPU solve diverged');
        onProgress({ iter: it, residual: rel, gpu: true });
        if (rel < tol) break;
        if (rel < 0.7 * best) { best = rel; bestIt = it; } else if (it - bestIt >= 4 * batch) break; // stalled
      }
      enc = device.createCommandEncoder(); enc.copyBufferToBuffer(X, 0, outBuf, 0, 4 * n); device.queue.submit([enc.finish()]);
      await outBuf.mapAsync(GPUMapMode.READ);
      const xf = new Float32Array(outBuf.getMappedRange());
      const x = new Float64Array(n); for (let i = 0; i < n; i++) x[i] = xf[i] * bnorm;
      outBuf.unmap();
      return { x, iterations: it, residual: rel };
    };
    const outBuf = device.createBuffer({ size: 4 * n, usage: U.MAP_READ | U.COPY_DST }); buffers.push(outBuf);
    return { solve, adapter: dev.name + (dev.fallback ? ' (software)' : ''), destroy: () => { for (const bb of buffers) bb.destroy(); } };
  } catch (err) {
    for (const bb of buffers) bb.destroy();
    throw err;
  }
}
