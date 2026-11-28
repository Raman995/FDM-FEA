// Verification of the solver against closed-form solutions.
// Run: node test/verify.mjs
import { runAnalysis } from '../js/fea/analyze.js';
import { box, cylinder } from '../js/fea/shapes.js';
import { meshVolume } from '../js/fea/geometry.js';

const iso = { label: 'iso', Exy: 2000, Ez: 2000, nuxy: 0.3, nuzx: 0.3, Gxz: 2000 / 2.6, Xt: 50, Xc: 60, Zt: 25, Zc: 60, Sz: 20, density: 1.2, beta: 0 };
const solidPrint = { layerHeight: 0.2, lineWidth: 0.45, infill: 1, walls: 2, topBottomLayers: 4, pattern: 'grid', adhesion: 1 };

function facesWhere(tris, pred) {
  const out = [];
  for (let t = 0; t < tris.length / 9; t++) {
    let ok = true;
    for (let v = 0; v < 3; v++) if (!pred(tris[t * 9 + 3 * v], tris[t * 9 + 3 * v + 1], tris[t * 9 + 3 * v + 2])) ok = false;
    if (ok) out.push(t);
  }
  return out;
}
let fails = 0;
function check(name, got, want, tolPct) {
  const err = 100 * Math.abs(got - want) / Math.abs(want);
  const ok = err <= tolPct;
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: got ${got.toFixed(4)}, expected ${want.toFixed(4)} (${err.toFixed(1)}% err, tol ${tolPct}%)`);
}
// nodal field value nearest to a part-frame point
function probe(res, field, p) {
  let best = -1, bd = Infinity;
  for (let i = 0; i < res.pos.length / 3; i++) {
    const d = (res.pos[3 * i] - p[0]) ** 2 + (res.pos[3 * i + 1] - p[1]) ** 2 + (res.pos[3 * i + 2] - p[2]) ** 2;
    if (d < bd) { bd = d; best = i; }
  }
  return field === 'uz' ? res.disp[3 * best + 2] : res.fields[field][best];
}

// 1. Cantilever 100 x 10 x 10, tip load 100 N (-z): Timoshenko deflection
{
  const tris = new Float32Array(box(0, 0, 0, 100, 10, 10));
  const res = await runAnalysis({
    tris, material: iso, print: solidPrint, buildDir: [0, 0, 1], elementSize: 2,
    fixtures: [{ type: 'fixed', faces: facesWhere(tris, x => Math.abs(x) < 1e-6) }],
    loads: [{ type: 'force', faces: facesWhere(tris, x => Math.abs(x - 100) < 1e-6), dirMode: 'vector', dir: [0, 0, -1], magnitude: 100 }],
  });
  const E = 2000, I = 10 * 10 ** 3 / 12, G = E / 2.6, L = 100, P = 100;
  const delta = P * L ** 3 / (3 * E * I) + P * L / (5 / 6 * G * 100);
  check('Cantilever tip deflection (mm)', -probe(res, 'uz', [100, 5, 5]), delta, 4);
  check('Cantilever bending stress at mid-span, top fibre (MPa)', probe(res, 'vonMises', [50, 5, 10]), P * 50 * 5 / I, 6);
  check('Equilibrium: reaction Fz (N)', res.summary.reaction[2], 100, 0.5);
  console.log(`      ${res.summary.elements} elements, ${res.summary.iterations} CG iterations, ${res.summary.timeMs} ms`);
}

// 2. Layer orientation: 10x10x50 bar in tension, 1000 N -> 10 MPa
for (const [label, dir, wantSF] of [['upright (load across layers)', [0, 0, 1], 'Zt'], ['flat (load along layers)', [1, 0, 0], 'Xt']]) {
  const tris = new Float32Array(box(0, 0, 0, 10, 10, 50));
  const res = await runAnalysis({
    tris, material: 'PLA', print: solidPrint, buildDir: dir, elementSize: 1.25,
    fixtures: [{ type: 'slider', faces: facesWhere(tris, (x, y, z) => Math.abs(z) < 1e-6) }],
    loads: [{ type: 'pressure', faces: facesWhere(tris, (x, y, z) => Math.abs(z - 50) < 1e-6), magnitude: -10 }],
  });
  const want = { Zt: 28, Xt: 55 }[wantSF] / 10;
  check(`Tension bar ${label}: stress (MPa)`, probe(res, 'vonMises', [5, 5, 25]), 10, 2);
  check(`Tension bar ${label}: safety factor`, probe(res, 'safetyFactor', [5, 5, 25]), want, 3);
}

// 3. Torsion of a 10 mm diameter shaft, T = 1000 N.mm -> tau = T r / J
{
  const tris = new Float32Array(cylinder(5, 0, 50, 96));
  const res = await runAnalysis({
    tris, material: iso, print: solidPrint, buildDir: [1, 0, 0], elementSize: 0.5,
    fixtures: [{ type: 'fixed', faces: facesWhere(tris, (x, y, z) => Math.abs(z) < 1e-6) }],
    loads: [{ type: 'torque', faces: facesWhere(tris, (x, y, z) => Math.abs(z - 50) < 1e-6), axis: [0, 0, 1], magnitude: 1000 }],
  });
  const J = Math.PI * 5 ** 4 / 2, tau = 1000 * 5 / J;
  // von Mises in pure shear = sqrt(3) tau; probe at mid-length on the surface, average around circumference
  let acc = 0, n = 0;
  for (let a = 0; a < 2 * Math.PI; a += Math.PI / 8) { acc += probe(res, 'vonMises', [4.75 * Math.cos(a), 4.75 * Math.sin(a), 25]); n++; }
  check('Shaft torsion shear stress at r=4.75 mm (MPa)', acc / n / Math.sqrt(3), tau * 4.75 / 5, 8);
  // twist angle = T L / (G J)
  console.log(`      ${res.summary.elements} elements, ${res.summary.iterations} CG iterations, ${res.summary.timeMs} ms`);
}

// 4. Gravity: reaction equals weight
{
  const tris = new Float32Array(box(0, 0, 0, 20, 20, 20));
  const res = await runAnalysis({
    tris, material: 'PLA', print: solidPrint, buildDir: [0, 0, 1], elementSize: 2,
    fixtures: [{ type: 'fixed', faces: facesWhere(tris, (x, y, z) => Math.abs(z) < 1e-6) }],
    loads: [{ type: 'gravity', dir: [0, 0, -1], magnitude: 1 }],
  });
  check('Self-weight reaction (N)', res.summary.reaction[2], 8000 * 1.24e-9 * 9810, 1);
}
// 5. Multigrid vs plain Jacobi CG: same answer on a part with infill (stiffness contrast),
//    a slider support and a fixed face.
{
  const tris = new Float32Array(box(0, 0, 0, 60, 20, 12));
  const job = {
    tris, material: 'PETG', print: { layerHeight: 0.2, lineWidth: 0.45, walls: 2, topBottomLayers: 4, infill: 0.2, pattern: 'gyroid', adhesion: 1 },
    buildDir: [0, 0, 1], elementSize: 1,
    fixtures: [{ type: 'fixed', faces: facesWhere(tris, x => Math.abs(x) < 1e-6) }, { type: 'slider', faces: facesWhere(tris, (x, y) => Math.abs(y) < 1e-6) }],
    loads: [{ type: 'force', faces: facesWhere(tris, x => Math.abs(x - 60) < 1e-6), dirMode: 'vector', dir: [0, 0.3, -1], magnitude: 50 }],
  };
  const mg = await runAnalysis({ ...job, preconditioner: 'multigrid' });
  const jc = await runAnalysis({ ...job, preconditioner: 'jacobi' });
  check('Multigrid = Jacobi: max displacement (mm)', mg.summary.displacement.value, jc.summary.displacement.value, 0.01);
  check('Multigrid = Jacobi: max von Mises (MPa)', mg.summary.vonMises.value, jc.summary.vonMises.value, 0.05);
  console.log(`      ${mg.summary.elements} elements: multigrid ${mg.summary.iterations} iterations (${mg.summary.solveMs} ms), Jacobi ${jc.summary.iterations} iterations (${jc.summary.solveMs} ms)`);
}
console.log(fails ? `\n${fails} check(s) FAILED` : '\nAll checks passed');
process.exit(fails ? 1 : 0);
