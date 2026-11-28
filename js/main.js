import { Viewer, turbo } from './viewer.js';
import { MATERIALS, INFILL_PATTERNS, effectiveMaterial } from './fea/materials.js';
import { parseSTL, meshVolume } from './fea/geometry.js';
import { selectionInfo } from './fea/loads.js';
import { prepareModel, floodSelect, buildInterpolation, interpolateField, locate, mapFacesToTriangles, pointTriDist2 } from './model.js';
import { Onshape } from './onshape.js';

const $ = id => document.getElementById(id);
const fmt = (v, d = 3) => !Number.isFinite(v) ? '—' : Math.abs(v) >= 1e4 || (Math.abs(v) < 1e-3 && v !== 0) ? v.toExponential(2) : (+v.toPrecision(d)).toLocaleString(undefined, { maximumFractionDigits: 6 });
const fmtVec = v => `(${v.map(x => (+x).toFixed(1)).join(', ')})`;
const fmtDir = v => `(${v.map(x => { const r = (+x).toFixed(2); return r === '-0.00' ? '0.00' : r; }).join(', ')})`;

const state = { model: null, fixtures: [], loads: [], picking: null, result: null, interp: null, nextId: 1, partName: '' };
const viewer = new Viewer($('canvas'));

// ---------- static UI setup ----------
for (const [k, m] of Object.entries(MATERIALS)) $('material').add(new Option(m.label, k));
$('material').add(new Option('Custom', 'custom'));
for (const [k, p] of Object.entries(INFILL_PATTERNS)) $('pattern').add(new Option(p.label, k));
$('pattern').value = 'gyroid';
const PROP_DEFS = [
  ['Exy', 'E in-plane (XY)', 'MPa'], ['Ez', 'E across layers (Z)', 'MPa'], ['nuxy', 'ν in-plane', ''], ['nuzx', 'ν Z→XY', ''],
  ['Gxz', 'Interlayer shear modulus', 'MPa'], ['Xt', 'Tensile strength XY', 'MPa'], ['Xc', 'Compressive strength XY', 'MPa'],
  ['Zt', 'Layer adhesion (Z tensile)', 'MPa'], ['Zc', 'Compressive strength Z', 'MPa'], ['Sz', 'Interlayer shear strength', 'MPa'], ['density', 'Density', 'g/cm³'],
];
let customMat = { ...MATERIALS.PLA, label: 'Custom' };
function renderProps() {
  const key = $('material').value;
  const m = key === 'custom' ? customMat : MATERIALS[key];
  $('props').innerHTML = PROP_DEFS.map(([k, l, u]) => `<tr><td>${l}${u ? ` <small>(${u})</small>` : ''}</td><td><input data-k="${k}" type="number" step="any" value="${m[k]}"></td></tr>`).join('');
  $('props').querySelectorAll('input').forEach(inp => inp.addEventListener('change', () => {
    if ($('material').value !== 'custom') { customMat = { ...MATERIALS[$('material').value], label: 'Custom (' + MATERIALS[$('material').value].label + ')' }; $('material').value = 'custom'; }
    customMat[inp.dataset.k] = +inp.value; updateEffective();
  }));
  updateEffective();
}
function currentMaterial() { const k = $('material').value; return k === 'custom' ? customMat : MATERIALS[k]; }
function printSettings() {
  return { layerHeight: +$('layer').value, lineWidth: +$('linew').value, walls: +$('walls').value, topBottomLayers: +$('tb').value,
    infill: +$('infill').value / 100, pattern: $('pattern').value, adhesion: +$('adhesion').value };
}
// Base build direction: the part axis that points up off the bed before any tilt.
function baseBuildDir() {
  const v = $('build-dir').value;
  if (v !== 'custom') return v.split(',').map(Number);
  const d = [...$('build-custom').querySelectorAll('input')].map(i => +i.value);
  return Math.hypot(...d) > 0 ? d : [0, 0, 1];
}
// The two horizontal axes (perpendicular to the base build direction) the part can be tilted about.
function tiltAxes(base) {
  const l = Math.hypot(...base); const d = base.map(v => v / l);
  const named = [['X', [1, 0, 0]], ['Y', [0, 1, 0]], ['Z', [0, 0, 1]]].filter(([, a]) => Math.abs(a[0] * d[0] + a[1] * d[1] + a[2] * d[2]) < 1e-9);
  if (named.length === 2) return named.map(([n, a]) => ({ label: `Part ${n} axis`, axis: a }));
  let u = Math.abs(d[2]) < 0.9 ? [-d[1], d[0], 0] : [0, -d[2], d[1]];
  const ul = Math.hypot(...u); u = u.map(x => x / ul);
  const w = [d[1] * u[2] - d[2] * u[1], d[2] * u[0] - d[0] * u[2], d[0] * u[1] - d[1] * u[0]];
  return [{ label: `Horizontal axis 1 ${fmtDir(u)}`, axis: u }, { label: `Horizontal axis 2 ${fmtDir(w)}`, axis: w }];
}
function refreshTiltAxes() {
  const sel = $('tilt-axis'), prev = sel.value, axes = tiltAxes(baseBuildDir());
  sel.innerHTML = '';
  axes.forEach((a, i) => sel.add(new Option(a.label, String(i))));
  sel.value = axes[+prev] ? prev : '0';
}
function tiltAngle() {
  const v = $('tilt').value;
  return v === 'custom' ? (+$('tilt-custom').value || 0) : +v;
}
// Rotate v about unit axis a by ang degrees (Rodrigues).
function rotateAbout(v, a, ang) {
  const t = ang * Math.PI / 180, c = Math.cos(t), sn = Math.sin(t);
  const dot = a[0] * v[0] + a[1] * v[1] + a[2] * v[2];
  const cr = [a[1] * v[2] - a[2] * v[1], a[2] * v[0] - a[0] * v[2], a[0] * v[1] - a[1] * v[0]];
  return [0, 1, 2].map(k => v[k] * c + cr[k] * sn + a[k] * dot * (1 - c));
}
// Layer normal (stacking direction) in the part frame, after the tilt. Layers are planes perpendicular to it.
function buildDir() {
  const base = baseBuildDir(), l = Math.hypot(...base), d = base.map(v => v / l);
  const ang = tiltAngle(); if (!ang) return base;
  const ax = tiltAxes(base)[+$('tilt-axis').value || 0].axis;
  return rotateAbout(d, ax, ang).map(v => Math.abs(v) < 1e-12 ? 0 : v);
}
function updateEffective() {
  const base = currentMaterial();
  const m = effectiveMaterial(base, printSettings());
  const ratio = m.Zt / m.Xt;
  $('eff-mat').innerHTML = `Effective for these settings: layer adhesion <b>${fmt(m.Zt)} MPa</b> vs ${fmt(m.Xt)} MPa along layers (<b>${Math.round(ratio * 100)}%</b>), interlayer shear ${fmt(m.Sz)} MPa. Walls ${fmt(m.wallThickness)} mm, skins ${fmt(m.skinThickness)} mm.` + (base.warning ? `<br><span style="color:var(--warn)">${base.warning}</span>` : '');
  viewer.setLayers(buildDir(), +$('layer').value || 0.2, $('show-layers').checked, $('show-plate').checked);
  const d = buildDir(), ang = tiltAngle();
  $('layer-dir').innerHTML = `Layer lines are drawn on the part as it sits in Onshape. Layers stack along ${fmtDir(d)}` +
    (ang ? `: the part is tilted ${fmt(ang)}° about the ${$('tilt-axis').selectedOptions[0]?.text.replace(/ \(.*/, '') || 'chosen axis'}, so the layers lean ${fmt(Math.abs(ang))}° relative to a flat print.` : '.');
}
$('material').addEventListener('change', renderProps);
for (const id of ['layer', 'linew', 'walls', 'tb', 'infill', 'pattern', 'adhesion', 'show-layers', 'show-plate', 'tilt-axis', 'tilt-custom']) $(id).addEventListener('change', () => { updateEffective(); markStale(); });
$('build-dir').addEventListener('change', () => { $('build-custom').hidden = $('build-dir').value !== 'custom'; refreshTiltAxes(); updateEffective(); markStale(); });
$('build-custom').addEventListener('change', () => { refreshTiltAxes(); updateEffective(); markStale(); });
$('tilt').addEventListener('change', () => { $('tilt-custom-row').hidden = $('tilt').value !== 'custom'; updateEffective(); markStale(); });
refreshTiltAxes();
renderProps();

// ---------- model loading ----------
async function loadSTLBuffer(buf, name) {
  let tris = parseSTL(buf);
  const sc = +$('units').value;
  if (sc !== 1) tris = tris.map(v => v * sc);
  if (meshVolume(tris) < 0) { // inverted normals: flip winding
    for (let t = 0; t < tris.length; t += 9) for (let k = 0; k < 3; k++) { const a = tris[t + 3 + k]; tris[t + 3 + k] = tris[t + 6 + k]; tris[t + 6 + k] = a; }
  }
  state.model = prepareModel(tris);
  state.partName = name;
  state.fixtures = []; state.loads = []; state.result = null; state.interp = null; state.picking = null; state.faceMap = null;
  viewer.setModel(state.model);
  viewer.setMarkers([], $('overlay'));
  $('results').hidden = true;
  const b = state.model.bbox;
  $('model-info').innerHTML = `<b>${name}</b><br>${(tris.length / 9).toLocaleString()} triangles · ${fmt(b.max[0] - b.min[0])} × ${fmt(b.max[1] - b.min[1])} × ${fmt(b.max[2] - b.min[2])} mm · ${fmt(Math.abs(meshVolume(tris)) / 1000)} cm³`;
  updateEffective();
  renderItems();
}
$('stl-file').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  try { await loadSTLBuffer(await f.arrayBuffer(), f.name); } catch (err) { alertMsg(err.message); }
  e.target.value = '';
});
$('sample').addEventListener('change', async e => {
  const name = e.target.value; if (!name) return;
  $('units').value = '1';
  const buf = await (await fetch(`samples/${name}.stl`)).arrayBuffer();
  await loadSTLBuffer(buf, name);
  presetSample(name);
  e.target.value = '';
});
function alertMsg(msg) { $('model-info').innerHTML = `<span style="color:var(--bad)">${msg}</span>`; }

// Pre-configured load cases for the samples so a first run is one click.
function presetSample(name) {
  const m = state.model, tris = m.tris;
  const where = pred => { const out = []; for (let t = 0; t < m.nt; t++) { let ok = true; for (let v = 0; v < 3; v++) if (!pred(tris[t * 9 + 3 * v], tris[t * 9 + 3 * v + 1], tris[t * 9 + 3 * v + 2])) ok = false; if (ok) out.push(t); } return out; };
  const e = 1e-4;
  if (name === 'cantilever-bar') {
    addItem('fixture', 'fixed', { faces: where(x => Math.abs(x) < e) });
    addItem('load', 'force', { faces: where(x => Math.abs(x - 100) < e), dirMode: 'vector', dir: [0, 0, -1], magnitude: 60 });
    $('build-dir').value = '0,0,1';
  } else if (name === 'l-bracket') {
    // bolted down by its foot, pushed sideways at the top of the upright leg
    addItem('fixture', 'fixed', { faces: where((x, y, z) => Math.abs(z) < e) });
    addItem('load', 'force', { faces: where((x, y, z) => Math.abs(z - 60) < e), dirMode: 'vector', dir: [1, 0, 0], magnitude: 25 });
    $('build-dir').value = '0,0,1';
  } else if (name === 'shaft') {
    addItem('fixture', 'fixed', { faces: where((x, y, z) => Math.abs(z) < e) });
    addItem('load', 'torque', { faces: where((x, y, z) => Math.abs(z - 60) < e), axisMode: 'normal', magnitude: 3000 });
    $('build-dir').value = '0,0,1';
  } else if (name === 'plate-with-hole') {
    addItem('fixture', 'fixed', { faces: where(x => Math.abs(x) < e) });
    addItem('load', 'bearing', { faces: where((x, y) => Math.hypot(x - 62, y - 15) < 6 + 1e-3), dir: [1, 0, 0], magnitude: 400 });
    $('build-dir').value = '0,0,1';
  }
  updateEffective();
}

// ---------- fixtures & loads ----------
const TYPES = {
  fixed: { kind: 'fixture', label: 'Fixed', color: 0x2f6fdb, fields: [] },
  slider: { kind: 'fixture', label: 'Slider', color: 0x14a3a3, fields: [] },
  axes: { kind: 'fixture', label: 'Fixed axes', color: 0x5b5bd6, fields: [{ k: 'axes', type: 'axes', label: 'Lock' }] },
  displacement: { kind: 'fixture', label: 'Displacement', color: 0x8a4fd6, fields: [{ k: 'vector', type: 'vec', label: 'Δ (mm)', def: [0, 0, -0.5] }] },
  force: { kind: 'load', label: 'Force', color: 0xe8710a, fields: [
    { k: 'magnitude', type: 'num', label: 'Force', unit: 'N', def: 100 },
    { k: 'dirMode', type: 'select', label: 'Direction', def: 'vector', options: [['normal-in', 'Push (into face)'], ['normal-out', 'Pull (out of face)'], ['vector', 'Any direction']] },
    { k: 'dir', type: 'vec', label: 'Vector', def: [0, 0, -1], showIf: it => it.dirMode === 'vector', angles: true }] },
  pressure: { kind: 'load', label: 'Pressure', color: 0xd93f3f, fields: [{ k: 'magnitude', type: 'num', label: 'Pressure', unit: 'MPa', def: 0.5, hint: '+ pushes in, − pulls (suction). 1 MPa = 145 psi' }] },
  torque: { kind: 'load', label: 'Torque', color: 0xc2185b, fields: [
    { k: 'magnitude', type: 'num', label: 'Torque', unit: 'N·mm', def: 1000, hint: 'Right-hand rule about the axis. 1 N·m = 1000 N·mm' },
    { k: 'axisMode', type: 'select', label: 'Axis', def: 'normal', options: [['normal', 'Face normal'], ['vector', 'Custom']] },
    { k: 'axis', type: 'vec', label: 'Axis', def: [0, 0, 1], showIf: it => it.axisMode === 'vector', angles: true }] },
  bending: { kind: 'load', label: 'Bending moment', color: 0x9c27b0, fields: [
    { k: 'magnitude', type: 'num', label: 'Moment', unit: 'N·mm', def: 1000 },
    { k: 'axis', type: 'vec', label: 'Axis', def: [0, 1, 0], angles: true }] },
  bearing: { kind: 'load', label: 'Bearing load', color: 0xef6c00, fields: [
    { k: 'magnitude', type: 'num', label: 'Force', unit: 'N', def: 200, hint: 'Cosine-distributed pin load on a hole / boss' },
    { k: 'dir', type: 'vec', label: 'Direction', def: [1, 0, 0], angles: true }] },
  gravity: { kind: 'load', label: 'Gravity / accel.', color: 0x607d8b, noFaces: true, fields: [
    { k: 'magnitude', type: 'num', label: 'Acceleration', unit: 'g', def: 1 },
    { k: 'dir', type: 'vec', label: 'Direction', def: [0, 0, -1], angles: true }] },
};
function addItem(kind, type, init = {}) {
  const def = TYPES[type];
  const it = { id: state.nextId++, kind, type, faces: [], axes: { x: true, y: true, z: true } };
  for (const f of def.fields) if (f.def !== undefined) it[f.k] = Array.isArray(f.def) ? [...f.def] : f.def;
  Object.assign(it, init);
  it.name = `${def.label} ${(kind === 'fixture' ? state.fixtures : state.loads).filter(x => x.type === type).length + 1}`;
  (kind === 'fixture' ? state.fixtures : state.loads).push(it);
  if (!def.noFaces && !init.faces) startPick(it);
  renderItems(); markStale();
  return it;
}
$('add-fixture').addEventListener('change', e => { if (e.target.value && state.model) addItem('fixture', e.target.value); e.target.value = ''; });
$('add-load').addEventListener('change', e => { if (e.target.value && state.model) addItem('load', e.target.value); e.target.value = ''; });

function vecFromAngles(az, el) { const a = az * Math.PI / 180, e = el * Math.PI / 180; return [Math.cos(e) * Math.cos(a), Math.cos(e) * Math.sin(a), Math.sin(e)]; }
function anglesFromVec(v) { const l = Math.hypot(...v) || 1; return [Math.atan2(v[1], v[0]) * 180 / Math.PI, Math.asin(Math.max(-1, Math.min(1, v[2] / l))) * 180 / Math.PI]; }

function renderItems() {
  for (const [list, el] of [[state.fixtures, $('fixtures')], [state.loads, $('loads')]]) {
    el.innerHTML = '';
    for (const it of list) {
      const def = TYPES[it.type];
      const d = document.createElement('div');
      d.className = 'item' + (state.picking === it ? ' picking' : '');
      d.style.setProperty('--c', '#' + def.color.toString(16).padStart(6, '0'));
      const area = it.faces.length && state.model ? selectionInfo(state.model.tris, it.faces).area : 0;
      d.innerHTML = `<div class="top"><b>${it.name}</b>${def.noFaces ? '' : `<button data-a="pick" class="${state.picking === it ? 'active' : ''}">${state.picking === it ? 'Done' : 'Pick'}</button>`}<button data-a="del" title="Remove">✕</button></div>
        ${def.noFaces ? '<div class="meta">Acts on the whole part</div>' : `<div class="meta">${it.faces.length ? `${it.faces.length} facets · ${fmt(area)} mm²` : '<span style="color:var(--warn)">No faces selected</span>'}</div>`}
        ${state.picking === it && onshapeFaces() ? '<div class="meta pick-hint">Select faces in Onshape’s graphics area. This item follows your Onshape selection. Click <b>Done</b> when finished.</div>' : ''}`;
      for (const f of def.fields) {
        if (f.showIf && !f.showIf(it)) continue;
        const row = document.createElement('div'); row.className = 'row';
        if (f.type === 'num') {
          row.innerHTML = `<label>${f.label} <small>${f.unit}</small></label><input type="number" step="any" value="${it[f.k]}">`;
          row.querySelector('input').addEventListener('change', e => { it[f.k] = +e.target.value; markStale(); updateGlyphs(); });
        } else if (f.type === 'select') {
          row.innerHTML = `<label>${f.label}</label><select>${f.options.map(([v, l]) => `<option value="${v}" ${it[f.k] === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
          row.querySelector('select').addEventListener('change', e => { it[f.k] = e.target.value; renderItems(); markStale(); updateGlyphs(); });
        } else if (f.type === 'vec') {
          row.className = 'row vec';
          row.innerHTML = `<label>${f.label}</label>` + it[f.k].map((v, i) => `<input type="number" step="any" value="${+(+v).toFixed(4)}" title="${'XYZ'[i]}" placeholder="${'XYZ'[i]}">`).join('');
          row.querySelectorAll('input').forEach((inp, i) => inp.addEventListener('change', e => { it[f.k][i] = +e.target.value; renderItems(); markStale(); updateGlyphs(); }));
          d.appendChild(row);
          if (f.angles) {
            const [az, el2] = anglesFromVec(it[f.k]);
            const r2 = document.createElement('div'); r2.className = 'row vec';
            r2.innerHTML = `<label><small>or angles: azimuth / elevation°</small></label><input type="number" step="any" value="${az.toFixed(1)}" title="Azimuth from +X toward +Y"><input type="number" step="any" value="${el2.toFixed(1)}" title="Elevation above the XY plane">`;
            const [ia, ie] = r2.querySelectorAll('input');
            const upd = () => { const mag = Math.hypot(...it[f.k]) || 1; it[f.k] = vecFromAngles(+ia.value, +ie.value).map(v => +(v * mag).toFixed(6)); renderItems(); markStale(); updateGlyphs(); };
            ia.addEventListener('change', upd); ie.addEventListener('change', upd);
            d.appendChild(r2);
          }
          continue;
        } else if (f.type === 'axes') {
          row.innerHTML = `<label>${f.label}</label>` + ['x', 'y', 'z'].map(a => `<label class="check"><input type="checkbox" data-ax="${a}" ${it.axes[a] ? 'checked' : ''}>${a.toUpperCase()}</label>`).join('');
          row.querySelectorAll('input').forEach(inp => inp.addEventListener('change', e => { it.axes[inp.dataset.ax] = e.target.checked; markStale(); }));
        }
        d.appendChild(row);
        if (f.hint) { const h = document.createElement('div'); h.className = 'hint'; h.textContent = f.hint; d.appendChild(h); }
      }
      d.querySelector('[data-a=del]').addEventListener('click', () => {
        list.splice(list.indexOf(it), 1); if (state.picking === it) stopPick(); renderItems(); markStale();
      });
      d.querySelector('[data-a=pick]')?.addEventListener('click', () => state.picking === it ? stopPick() : startPick(it));
      el.appendChild(d);
    }
  }
  updateColors(); updateGlyphs();
}

// ---------- picking ----------
function startPick(it) {
  state.picking = it;
  if (state.result) showResults(false);
  if (onshapeFaces()) {
    // Show the item's current faces in Onshape, then follow the Onshape selection.
    const ids = new Set(); for (const t of it.faces) { const f = state.faceMap.faceOf[t]; if (f >= 0) ids.add(state.faceMap.ids[f]); }
    onshape.highlight([...ids]);
  }
  $('pick-banner').hidden = false;
  $('pick-banner').innerHTML = `Picking faces for <b>${it.name}</b> — click faces on the model <button id="pick-done">Done</button>`;
  $('pick-done').onclick = stopPick;
  renderItems();
}
// True when faces can be picked in Onshape's own graphics area (inside Onshape, face IDs known).
function onshapeFaces() { return !!(onshape?.embedded && onshape.inOnshape && state.faceMap); }
function pickFromOnshape(faceIds) {
  const it = state.picking; if (!it || !state.faceMap || !state.model) return false;
  const want = new Set(faceIds), { faceOf, ids } = state.faceMap, out = [];
  for (let t = 0; t < faceOf.length; t++) if (faceOf[t] >= 0 && want.has(ids[faceOf[t]])) out.push(t);
  if (!out.length) return false;
  it.faces = out;
  renderItems(); markStale();
  return true;
}
// Highlight the Onshape face nearest to a point (part frame, mm).
function highlightAt(p, bubble) {
  if (!onshapeFaces() || !p) return false;
  const tris = state.model.tris, { faceOf, ids } = state.faceMap;
  let best = Infinity, bt = -1;
  for (let t = 0; t < faceOf.length; t++) {
    if (faceOf[t] < 0) continue;
    const d = pointTriDist2(p, tris, t * 9); if (d < best) { best = d; bt = t; }
  }
  if (bt < 0) return false;
  onshape.highlight([ids[faceOf[bt]]]);
  if (bubble) onshape.showBubble(bubble);
  return true;
}
function stopPick() { state.picking = null; $('pick-banner').hidden = true; renderItems(); }
viewer.onPick = (subFace, point, ev) => {
  if (!state.picking || !state.model) return;
  const orig = state.model.sub.subToOrig[subFace];
  const it = state.picking;
  const set = new Set(it.faces);
  const region = floodSelect(state.model, orig, $('pick-mode').value);
  if (set.has(orig)) region.forEach(t => set.delete(t)); else region.forEach(t => set.add(t));
  it.faces = [...set];
  renderItems(); markStale();
};

function hexToRgb(h) { return [(h >> 16 & 255) / 255, (h >> 8 & 255) / 255, (h & 255) / 255]; }
function updateColors() {
  if (!state.model) return;
  if (state.result && !state.picking && !state.stale) return applyResultColors();
  const sub = state.model.sub, nv = sub.positions.length / 3;
  const triColor = new Map();
  for (const it of [...state.fixtures, ...state.loads]) {
    const c = hexToRgb(TYPES[it.type].color);
    const cc = state.picking === it ? c : c.map(v => v * 0.75 + 0.25 * 0.75);
    for (const t of it.faces) triColor.set(t, cc);
  }
  const col = new Float32Array(nv * 3);
  const base = [0.78, 0.8, 0.83];
  for (let v = 0; v < nv; v++) col.set(triColor.get(sub.vertOrig[v]) || base, 3 * v);
  viewer.setColors(col);
  viewer.setPositions(sub.positions);
  viewer.showVoxel(false);
}
function updateGlyphs() {
  viewer.clearGlyphs();
  if (!state.model) return;
  for (const it of state.loads) {
    const def = TYPES[it.type];
    if (def.noFaces) { const b = state.model.bbox; const c = [0, 1, 2].map(k => (b.min[k] + b.max[k]) / 2); viewer.addArrow(c, it.dir, def.color, viewer.size * 0.5, false); continue; }
    if (!it.faces.length) continue;
    const info = selectionInfo(state.model.tris, it.faces);
    const n = info.normal, c = info.centroid;
    if (it.type === 'force') {
      const d = it.dirMode === 'normal-in' ? n.map(v => -v) : it.dirMode === 'normal-out' ? n : it.dir;
      const sgn = (+it.magnitude || 0) < 0 ? -1 : 1;
      viewer.addArrow(c, d.map(v => v * sgn), def.color, null, it.dirMode !== 'normal-out' && sgn > 0);
    } else if (it.type === 'pressure') {
      const sgn = (+it.magnitude || 0) >= 0 ? -1 : 1;
      viewer.addArrow(c, n.map(v => v * sgn), def.color, viewer.size * 0.25, sgn < 0);
    } else if (it.type === 'torque') {
      const ax = it.axisMode === 'normal' ? n : it.axis;
      viewer.addTwist(c, ax, def.color, Math.sign(it.magnitude || 1));
    } else if (it.type === 'bending') viewer.addTwist(c, it.axis, def.color, Math.sign(it.magnitude || 1));
    else if (it.type === 'bearing') viewer.addArrow(c, it.dir, def.color, null, false);
  }
}

// ---------- solving ----------
let worker = null, jobId = 0;
function getWorker() { if (!worker) worker = new Worker(new URL('./fea/worker.js', import.meta.url), { type: 'module' }); return worker; }
function markStale() { if (state.result) { state.stale = true; $('verdict').className = 'warn'; $('verdict').innerHTML = 'Inputs changed — run the analysis again to update.'; } }
function makeJob() {
  const m = state.model;
  const loads = state.loads.map(it => {
    const o = { ...it };
    if (it.type === 'torque' && it.axisMode === 'normal' && it.faces.length) o.axis = selectionInfo(m.tris, it.faces).normal;
    return o;
  });
  return { tris: m.tris, buildDir: buildDir(), material: currentMaterial(), print: printSettings(), criterion: $('criterion').value, gpu: $('use-gpu').checked && !!navigator.gpu,
    fixtures: state.fixtures.map(it => ({ ...it })), loads, targetElements: +$('resolution').value };
}
function runJob(kind, job) {
  return new Promise((resolve, reject) => {
    const id = ++jobId, w = getWorker();
    $('progress').hidden = false; $('run').disabled = $('orient').disabled = true;
    const onMsg = e => {
      if (e.data.id !== id) return;
      if (e.data.type === 'progress') { $('progress').querySelector('.bar div').style.width = `${Math.min(100, e.data.pct || 0)}%`; $('progress').querySelector('p').textContent = e.data.stage; return; }
      w.removeEventListener('message', onMsg);
      $('progress').hidden = true; $('run').disabled = $('orient').disabled = false;
      if (e.data.type === 'error') reject(new Error(e.data.message)); else resolve(e.data.result);
    };
    w.addEventListener('message', onMsg);
    w.onerror = err => { $('progress').hidden = true; $('run').disabled = $('orient').disabled = false; reject(new Error(err.message || 'Worker error')); };
    w.postMessage({ id, kind, job });
  });
}
$('run').addEventListener('click', async () => {
  if (!state.model) return alertMsg('Load a part first.');
  if (!state.fixtures.length) return showError('Add at least one fixture.');
  if (!state.loads.length) return showError('Add at least one load.');
  stopPick();
  try {
    const res = await runJob('analyze', makeJob());
    state.result = res; state.stale = false;
    state.interp = buildInterpolation(state.model, res);
    state.orient = null; $('orient-table').innerHTML = '';
    const maxD = res.summary.displacement?.value || 0;
    state.autoScale = maxD > 0 ? 0.08 * state.model.diag / maxD : 1;
    $('scale').value = 50;
    showResults(true);
    setPreview(true);
    if (matchMedia('(max-width: 760px)').matches) $('view').scrollIntoView({ behavior: 'smooth' });
    if (onshapeFaces()) highlightAt((res.summary.SFawayFromFixtures || res.summary.SF)?.location);
  } catch (err) { showError(err.message); }
});
function showError(msg) {
  $('progress').hidden = false; $('progress').querySelector('.bar div').style.width = '0';
  $('progress').querySelector('p').innerHTML = `<span style="color:var(--bad)">${msg}</span>`;
}
$('orient').addEventListener('click', async () => {
  if (!state.model || !state.fixtures.length || !state.loads.length) return showError('Load a part and add fixtures and loads first.');
  stopPick();
  const job = makeJob();
  job.targetElements = Math.min(job.targetElements, 12000);
  const r45 = Math.SQRT1_2;
  job.candidates = [{ label: 'Z up', dir: [0, 0, 1] }, { label: 'X up', dir: [1, 0, 0] }, { label: 'Y up', dir: [0, 1, 0] },
    { label: 'Z up, 45° about X', dir: [0, -r45, r45], base: '0,0,1', tilt: 45, axis: 0 }, { label: 'Z up, 45° about Y', dir: [r45, 0, r45], base: '0,0,1', tilt: 45, axis: 1 }];
  const cur = buildDir(), cl = Math.hypot(...cur);
  if (!job.candidates.some(c => Math.abs(c.dir.reduce((a, v, i) => a + v * cur[i], 0)) / cl > 1 - 1e-9)) job.candidates.push({ label: 'Current', dir: cur, current: true });
  try {
    const r = await runJob('orientation', job);
    state.orient = r.rows; renderOrient();
    $('results').hidden = false; setPreview(true);
  } catch (err) { showError(err.message); }
});
function renderOrient() {
  const rows = state.orient; if (!rows) return;
  const valid = rows.filter(r => Number.isFinite(r.SFaway ?? r.SF));
  const best = valid.reduce((a, b) => ((b.SFaway ?? b.SF) > (a?.SFaway ?? a?.SF ?? -1) ? b : a), null);
  $('orient-table').innerHTML = `<h3 style="margin:12px 0 4px;font-size:13px">Orientation study <small style="color:var(--muted);font-weight:400">(coarse mesh)</small></h3>
  <table><tr><th>Build axis</th><th>Min SF</th><th>Fails by</th><th>Peel σz</th></tr>${rows.map(r => r.error ? `<tr><td>${r.label}</td><td colspan="3">${r.error}</td></tr>` :
    `<tr class="${r === best ? 'best' : ''}"><td>${r.label}</td><td>${fmt(r.SFaway ?? r.SF, 2)}</td><td>${(r.modeAway ?? r.mode) === 'layer' ? 'layers' : 'bulk'}</td><td>${fmt(r.interlayerTension, 2)}</td></tr>`).join('')}</table>
  ${best ? `<p class="hint">Best: <b>${best.label}</b>. Supports, bed adhesion and print time are not considered. <button id="use-best">Use ${best.label}</button></p>` : ''}`;
  $('use-best')?.addEventListener('click', () => {
    if (!best.current) {
      const v = best.base || best.dir.join(','); const opt = [...$('build-dir').options].find(o => o.value === v);
      if (opt) $('build-dir').value = v; else { $('build-dir').value = 'custom'; $('build-custom').querySelectorAll('input').forEach((inp, i) => inp.value = best.dir[i]); }
      $('build-custom').hidden = $('build-dir').value !== 'custom';
      refreshTiltAxes();
      $('tilt').value = best.tilt ? String(best.tilt) : '0'; $('tilt-custom-row').hidden = true;
      if (best.tilt) $('tilt-axis').value = String(best.axis);
    }
    updateEffective(); markStale();
  });
}

// ---------- results display ----------
const FIELDS = {
  safetyFactor: { label: 'Safety factor (layer-aware)', unit: '', reverse: true, clampMax: 5 },
  vonMises: { label: 'Von Mises stress', unit: 'MPa' },
  interlayerNormal: { label: 'Interlayer normal stress σz (peel +)', unit: 'MPa', diverging: true },
  interlayerShear: { label: 'Interlayer shear τz', unit: 'MPa' },
  layerIndex: { label: 'Delamination index (≥1 fails)', unit: '', clampMax: 1.5 },
  beadIndex: { label: 'In-layer failure index (≥1 fails)', unit: '', clampMax: 1.5 },
  maxPrincipal: { label: 'Max principal stress', unit: 'MPa', diverging: true },
  minPrincipal: { label: 'Min principal stress', unit: 'MPa', diverging: true },
  displacement: { label: 'Displacement', unit: 'mm' },
  safetyFactorIso: { label: 'Safety factor (isotropic FEA, for comparison)', unit: '', reverse: true, clampMax: 5 },
};
for (const [k, f] of Object.entries(FIELDS)) $('field').add(new Option(f.label, k));
$('field').addEventListener('change', () => applyResultColors());
$('scale').addEventListener('input', () => applyResultColors());
$('voxel').addEventListener('change', () => applyResultColors());

function fieldRange(key, arr) {
  const f = FIELDS[key];
  let lo = Infinity, hi = -Infinity;
  for (const v of arr) { if (!Number.isFinite(v)) continue; if (v < lo) lo = v; if (v > hi) hi = v; }
  if (f.reverse) { const mn = Math.max(0, lo); lo = 0; hi = Math.max(f.clampMax, Math.min(hi, 3 * mn)); }
  else if (f.clampMax) { lo = 0; hi = Math.max(1, Math.min(f.clampMax, hi)); }
  else if (f.diverging) { const m = Math.max(Math.abs(lo), Math.abs(hi)) || 1; lo = -m; hi = m; }
  return [lo, hi];
}
function colorize(key, values, lo, hi) {
  const f = FIELDS[key], out = new Float32Array(values.length * 3);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) { out.set([0.5, 0.5, 0.5], 3 * i); continue; }
    let t = (v - lo) / (hi - lo || 1);
    if (f.reverse) t = 1 - t;
    out.set(turbo(0.08 + 0.88 * Math.min(1, Math.max(0, t))), 3 * i);
  }
  return out;
}
function scaleFactor() { const v = +$('scale').value; return v === 0 ? 0 : state.autoScale * Math.pow(10, (v - 50) / 25); }
function applyResultColors() {
  const res = state.result; if (!res || !state.model) return;
  const key = $('field').value, field = res.fields[key];
  const [lo, hi] = fieldRange(key, field);
  const k = scaleFactor();
  $('scale-val').textContent = k ? fmt(k, 2) : '0';
  if ($('voxel').checked) {
    const pos = new Float32Array(res.pos.length);
    for (let i = 0; i < pos.length; i++) pos[i] = res.pos[i] + k * res.disp[i];
    viewer.setVoxelMesh(pos, res.mesh.faces, colorize(key, field, lo, hi));
    viewer.showVoxel(true);
  } else {
    viewer.showVoxel(false);
    const vals = interpolateField(state.interp, field);
    viewer.setColors(colorize(key, vals, lo, hi));
    const P = state.model.sub.positions, out = new Float32Array(P.length);
    for (let c = 0; c < 3; c++) {
      const d = interpolateField(state.interp, res.disp, 3, c);
      for (let v = 0; v < d.length; v++) out[3 * v + c] = P[3 * v + c] + k * (Number.isFinite(d[v]) ? d[v] : 0);
    }
    viewer.setPositions(out);
  }
  drawLegend(key, lo, hi);
  // markers follow the deformation
  viewer.setMarkerPositions(p => { const ids = new Int32Array(8), w = new Float32Array(8); if (!locate(res, p.toArray(), ids, w)) return p; const q = p.clone(); for (let n = 0; n < 8; n++) { q.x += k * w[n] * res.disp[3 * ids[n]]; q.y += k * w[n] * res.disp[3 * ids[n] + 1]; q.z += k * w[n] * res.disp[3 * ids[n] + 2]; } return q; });
}
function drawLegend(key, lo, hi) {
  const f = FIELDS[key], cv = $('legend').querySelector('canvas'), ctx = cv.getContext('2d');
  for (let x = 0; x < cv.width; x++) { let t = x / (cv.width - 1); if (f.reverse) t = 1 - t; const [r, g, b] = turbo(0.08 + 0.88 * t); ctx.fillStyle = `rgb(${r * 255},${g * 255},${b * 255})`; ctx.fillRect(x, 0, 1, cv.height); }
  const ticks = [0, 0.25, 0.5, 0.75, 1].map(t => lo + t * (hi - lo));
  $('legend').querySelector('.ticks').innerHTML = ticks.map((v, i) => `<span>${fmt(v, 3)}${i === 4 && (f.reverse || f.clampMax) ? '+' : ''}</span>`).join('');
  $('legend').querySelector('.unit').textContent = f.unit ? `${f.label} (${f.unit})` : f.label;
}
function showResults(fresh) {
  const res = state.result; if (!res) return;
  $('results').hidden = false;
  $('os-results').hidden = !onshapeFaces();
  const s = res.summary;
  const sf = s.SFawayFromFixtures || s.SF;
  const iso = s.SFiso?.value;
  const modeTxt = sf?.mode === 'layer' ? 'layer separation (delamination between layers)' : 'in-layer fracture of the extrusions';
  const cls = sf.value < 1 ? 'bad' : sf.value < 1.5 ? 'warn' : 'ok';
  const verdict = sf.value < 1 ? `Predicted to FAIL (SF ${fmt(sf.value, 2)})` : sf.value < 1.5 ? `Marginal: SF ${fmt(sf.value, 2)}` : `OK: minimum SF ${fmt(sf.value, 2)}`;
  const optimism = iso && sf.value ? Math.round(100 * (iso / sf.value - 1)) : 0;
  $('verdict').className = cls;
  $('verdict').innerHTML = `${verdict}<small>Critical mode: ${modeTxt}, at ${fmtVec(sf.location)} mm.${optimism > 5 ? ` A conventional isotropic FEA would report SF ${fmt(iso, 2)}, ${optimism}% too optimistic.` : ''}</small>`;
  const row = (l, v, u = '') => `<tr><td>${l}</td><td>${v}${u ? ' ' + u : ''}</td></tr>`;
  const g = l => `<tr class="group"><td colspan="2">${l}</td></tr>`;
  $('summary').innerHTML =
    g('Stress') +
    row('Max von Mises', fmt(s.vonMises.value), 'MPa') +
    row('Max von Mises away from fixtures', fmt(s.vonMisesAwayFromFixtures?.value), 'MPa') +
    row('Max principal (tension)', fmt(s.maxPrincipal.value), 'MPa') +
    row('Min principal (compression)', fmt(s.minPrincipal.value), 'MPa') +
    g('Layer lines (build frame)') +
    row('Max interlayer peel σz', fmt(Math.max(0, s.interlayerTension.value)), 'MPa') +
    row('Max interlayer compression', fmt(Math.min(0, s.interlayerCompression.value)), 'MPa') +
    row('Max interlayer shear τz', fmt(s.interlayerShear.value), 'MPa') +
    row('Layer adhesion strength used', fmt(s.material.Zt), 'MPa') +
    g('Safety') +
    row('Min SF, layer-aware', fmt(s.SF.value, 3)) +
    row('Min SF away from fixtures', fmt(s.SFawayFromFixtures?.value, 3)) +
    row('Min SF if treated as isotropic', fmt(iso, 3)) +
    g('Deformation & checks') +
    row('Max displacement', fmt(s.displacement.value), 'mm') +
    row('Applied load (sum)', fmtVec(s.applied), 'N') +
    row('Reaction at fixtures', fmtVec(s.reaction), 'N') +
    row('Mass (with infill)', fmt(s.massGrams), 'g') +
    row('Mesh', `${s.elements.toLocaleString()} el., ${fmt(s.elementSize, 2)} mm`) +
    row('Solver', `${s.solver || 'CG'}: ${s.gpuIterations ? `${s.gpuIterations} GPU + ` : ''}${s.iterations} CPU it., solve ${((s.solveMs ?? s.timeMs) / 1000).toFixed(1)} s, total ${(s.timeMs / 1000).toFixed(1)} s${s.converged ? '' : ' (not converged)'}`);
  $('warnings').innerHTML = res.warnings.map(w => `<div>⚠ ${w}</div>`).join('') +
    (s.SF.value < (s.SFawayFromFixtures?.value ?? Infinity) * 0.8 ? `<div>ℹ The lowest SF (${fmt(s.SF.value, 2)}) is at a fixture. Stresses at sharp fixed edges are inflated by the idealised fully-rigid support; the verdict uses the value away from fixtures.</div>` : '');
  viewer.setMarkers([
    { label: `SF ${fmt(sf.value, 2)}`, pos: sf.location, color: 0xc5221f },
    { label: `σvm ${fmt(s.vonMises.value, 3)} MPa`, pos: s.vonMises.location, color: 0x222222 },
  ], $('overlay'));
  if (fresh) $('field').value = 'safetyFactor';
  $('probe').innerHTML = '<span class="hint">Click the model to probe stresses at a point.</span>';
  renderOrient();
  applyResultColors();
}
viewer.onProbe = (hit) => {
  const res = state.result; if (!res || state.picking || state.stale) return;
  const p = hit.point.toArray();
  const ids = new Int32Array(8), w = new Float32Array(8);
  let vals;
  if ($('voxel').checked) { const f = hit.face; vals = k => res.fields[k][f.a]; }
  else { if (!locate(res, p, ids, w)) return; vals = k => { let s = 0; for (let n = 0; n < 8; n++) s += w[n] * res.fields[k][ids[n]]; return s; }; }
  $('probe').innerHTML = `<b>Probe</b> at ${fmtVec(p)} mm<table>${['safetyFactor', 'vonMises', 'interlayerNormal', 'interlayerShear', 'maxPrincipal', 'minPrincipal', 'displacement'].map(k => `<tr><td>${FIELDS[k].label}</td><td>${fmt(vals(k))} ${FIELDS[k].unit}</td></tr>`).join('')}</table>`;
};

// ---------- export ----------
function download(name, data, type) { const a = document.createElement('a'); a.href = typeof data === 'string' && data.startsWith('data:') ? data : URL.createObjectURL(new Blob([data], { type })); a.download = name; a.click(); }
$('exp-json').addEventListener('click', () => {
  const r = state.result; if (!r) return;
  download(`${state.partName || 'part'}-fdm-fea.json`, JSON.stringify({ part: state.partName, buildDirection: buildDir(), print: printSettings(), material: currentMaterial(), criterion: $('criterion').value,
    fixtures: state.fixtures.map(({ faces, ...x }) => ({ ...x, facets: faces.length })), loads: state.loads.map(({ faces, ...x }) => ({ ...x, facets: faces.length })), summary: r.summary, warnings: r.warnings }, null, 2), 'application/json');
});
$('exp-csv').addEventListener('click', () => {
  const r = state.result; if (!r) return;
  const keys = Object.keys(r.fields);
  const lines = ['x,y,z,ux,uy,uz,' + keys.join(',')];
  for (let i = 0; i < r.summary.nodes; i++) lines.push([r.pos[3 * i], r.pos[3 * i + 1], r.pos[3 * i + 2], r.disp[3 * i], r.disp[3 * i + 1], r.disp[3 * i + 2], ...keys.map(k => r.fields[k][i])].map(v => +(+v).toPrecision(6)).join(','));
  download(`${state.partName || 'part'}-nodal-results.csv`, lines.join('\n'), 'text/csv');
});
$('exp-png').addEventListener('click', () => download(`${state.partName || 'part'}-fdm-fea.png`, viewer.screenshot()));
$('fit').addEventListener('click', () => viewer.fitView());
$('theme').addEventListener('click', () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark'; viewer._setBackground();
});

// ---------- Onshape ----------
var onshape = new Onshape({
  onStatus: html => { $('model-info').innerHTML = html; },
  onFaces: ids => pickFromOnshape(ids),
  onFaceMap: faces => {
    state.faceMap = faces && state.model ? mapFacesToTriangles(state.model, faces) : null;
    const mapped = state.faceMap ? state.faceMap.faceOf.reduce((a, f) => a + (f >= 0), 0) : 0;
    if (state.faceMap && mapped < 0.9 * state.faceMap.faceOf.length) console.warn(`FDM-FEA: only ${mapped}/${state.faceMap.faceOf.length} triangles matched an Onshape face`);
    setPreview(!onshapeFaces() || !!state.result);
    renderItems();
  },
  onContext: os => { if (os.embedded) document.body.classList.add('in-onshape'); },
  onSTL: async (buf, name, material) => {
    $('units').value = '1';
    await loadSTLBuffer(buf, name);
    if (material) {
      const m = material.toLowerCase();
      const map = [['petg', 'PETG'], ['pla', 'PLA'], ['abs', 'ABS'], ['asa', 'ASA'], ['nylon', 'PA'], ['polyamide', 'PA'], ['polycarbonate', 'PC'], ['tpu', 'TPU']];
      const hit = map.find(([k]) => m.includes(k));
      if (hit) { $('material').value = hit[1]; renderProps(); }
    }
  },
});
// Inside Onshape the part is chosen and faces are picked in Onshape's own graphics area, so the
// app's 3D preview stays collapsed until there are results to show (Onshape does not let
// extensions draw colour contours in its viewport).
function setPreview(on) {
  const inOs = onshapeFaces();
  document.getElementById('app').classList.toggle('no-view', !on);
  $('preview-row').hidden = !inOs;
  $('preview-toggle').textContent = on ? 'Hide 3D preview' : 'Show 3D preview';
  if (on) requestAnimationFrame(() => { viewer.resize(); viewer.fitView(); });
}
$('preview-toggle').addEventListener('click', () => setPreview(document.getElementById('app').classList.contains('no-view')));
$('os-show-weak').addEventListener('click', () => {
  const s = state.result?.summary; const sf = s?.SFawayFromFixtures || s?.SF; if (!sf) return;
  highlightAt(sf.location, `FDM-FEA: lowest safety factor ${fmt(sf.value, 2)} is on the highlighted face.`);
});
$('os-show-peel').addEventListener('click', () => {
  const s = state.result?.summary; if (!s?.interlayerTension) return;
  highlightAt(s.interlayerTension.location, `FDM-FEA: highest layer peel stress ${fmt(Math.max(0, s.interlayerTension.value))} MPa is on the highlighted face.`);
});
onshape.init();
if (!navigator.gpu) { $('use-gpu').checked = false; $('use-gpu').disabled = true; $('gpu-info').textContent = 'This browser has no WebGPU, so the solver runs on the CPU (multigrid).'; }
if (onshape.embedded) $('os-debug-box').hidden = false;
window.__3dstress = { state, viewer, loadSTLBuffer, presetSample, onshape };
