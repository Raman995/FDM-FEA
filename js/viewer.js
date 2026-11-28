// Three.js viewer: model display, face picking, load glyphs, result contours, layer lines.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const VERT = `
attribute vec3 color;
varying vec3 vColor; varying vec3 vNormal; varying vec3 vWorld;
uniform vec3 uOffsetUnused;
void main() {
  vColor = color;
  vNormal = normalize(normalMatrix * normal);
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;
const FRAG = `
varying vec3 vColor; varying vec3 vNormal; varying vec3 vWorld;
uniform vec3 uBuildDir; uniform float uLayer; uniform float uShowLayers; uniform float uOrigin;
void main() {
  vec3 n = normalize(vNormal);
  if (!gl_FrontFacing) n = -n;
  vec3 l1 = normalize(vec3(0.4, 0.8, 0.6)), l2 = normalize(vec3(-0.6, -0.3, 0.4));
  float d = 0.38 + 0.5 * max(dot(n, l1), 0.0) + 0.22 * max(dot(n, l2), 0.0);
  vec3 c = vColor * d;
  if (uShowLayers > 0.5) {
    // Layer lines are planes perpendicular to the layer normal, drawn on the part where it sits.
    // When single layers are too fine to see on screen, every 2nd/4th/8th... layer is drawn
    // instead, so the orientation of the layers is always visible at any zoom.
    float t = (dot(vWorld, uBuildDir) - uOrigin) / uLayer;
    float w = fwidth(t);
    float k = max(1.0, exp2(ceil(log2(max(w, 1e-6) * 4.0))));
    float tk = t / k, wk = w / k;
    float dist = min(fract(tk), 1.0 - fract(tk));
    float line = 1.0 - smoothstep(0.0, max(wk, 0.02) * 1.3, dist);
    float band = mod(floor(tk), 2.0);
    c *= (1.0 - 0.34 * line) * (1.0 - 0.05 * band);
  }
  gl_FragColor = vec4(c, 1.0);
}`;

// Turbo colormap (polynomial approximation, Google AI, Apache 2.0)
export function turbo(x) {
  x = Math.min(1, Math.max(0, x));
  const r = 0.13572138 + x * (4.61539260 + x * (-42.66032258 + x * (132.13108234 + x * (-152.94239396 + x * 59.28637943))));
  const g = 0.09140261 + x * (2.19418839 + x * (4.84296658 + x * (-14.18503333 + x * (4.27729857 + x * 2.82956604))));
  const b = 0.10667330 + x * (12.64194608 + x * (-60.58204836 + x * (110.36276771 + x * (-89.90310912 + x * 27.34824973))));
  return [Math.min(1, Math.max(0, r)), Math.min(1, Math.max(0, g)), Math.min(1, Math.max(0, b))];
}

export class Viewer {
  constructor(container) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.1, 1e6);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(150, -200, 140);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.uniforms = { uBuildDir: { value: new THREE.Vector3(0, 0, 1) }, uLayer: { value: 0.2 }, uShowLayers: { value: 1 }, uOrigin: { value: 0 } };
    this.material = new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: FRAG, uniforms: this.uniforms, side: THREE.DoubleSide, extensions: { derivatives: true } });
    this.glyphs = new THREE.Group(); this.scene.add(this.glyphs);
    this.plate = new THREE.Group(); this.scene.add(this.plate);
    this.raycaster = new THREE.Raycaster();
    this.markers = [];
    this.onPick = null; this.onProbe = null;
    this._setBackground();
    const ro = new ResizeObserver(() => this.resize()); ro.observe(container);
    this.resize();
    let down = null;
    this.renderer.domElement.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY]; });
    this.renderer.domElement.addEventListener('pointerup', e => {
      if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) return;
      this._click(e);
    });
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => this._setBackground());
    const loop = () => { requestAnimationFrame(loop); this.controls.update(); this.renderer.render(this.scene, this.camera); this._updateMarkers(); };
    loop();
  }
  _setBackground() {
    const dark = document.documentElement.dataset.theme === 'dark' || (document.documentElement.dataset.theme !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    this.scene.background = new THREE.Color(dark ? 0x1b1e23 : 0xeef1f5);
  }
  resize() {
    const w = this.container.clientWidth || 1, h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h); this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
  }

  // ---- model ----
  setModel(model) {
    // model: { tris (Float32Array), sub: {positions, normals, indices, subToOrig}, bbox }
    this.model = model;
    if (this.mesh) { this.scene.remove(this.mesh); this.mesh.geometry.dispose(); }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(model.sub.positions.slice(), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(model.sub.normals, 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(model.sub.positions.length).fill(0.75), 3));
    g.setIndex(new THREE.BufferAttribute(model.sub.indices, 1));
    g.computeBoundingSphere();
    this.mesh = new THREE.Mesh(g, this.material);
    this.scene.add(this.mesh);
    if (this.voxelMesh) this.voxelMesh.visible = false;
    this.fitView();
  }
  fitView() {
    if (!this.model) return;
    const { min, max } = this.model.bbox;
    const c = new THREE.Vector3((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
    const r = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2 || 10;
    this.controls.target.copy(c);
    const dir = new THREE.Vector3(0.75, -1, 0.7).normalize();
    this.camera.position.copy(c).addScaledVector(dir, r * 3.2);
    this.camera.near = r / 100; this.camera.far = r * 100; this.camera.updateProjectionMatrix();
    this.size = r;
  }
  setLayers(buildDir, layerHeight, show, showPlate = false) {
    const d = new THREE.Vector3(...buildDir).normalize();
    this.uniforms.uBuildDir.value.copy(d);
    this.uniforms.uLayer.value = layerHeight;
    this.uniforms.uShowLayers.value = show ? 1 : 0;
    // plate: a grid square perpendicular to the build direction, under the part
    this.plate.clear();
    if (!this.model) return;
    const { min, max } = this.model.bbox;
    const c = new THREE.Vector3((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
    let lo = Infinity;
    const t = this.model.tris;
    for (let i = 0; i < t.length; i += 3) lo = Math.min(lo, t[i] * d.x + t[i + 1] * d.y + t[i + 2] * d.z);
    this.uniforms.uOrigin.value = lo;
    // The part never moves: only the layer lines turn. The build plate is optional.
    if (!showPlate) return;
    const r = this.size * 1.15;
    const grid = new THREE.GridHelper(r * 2, 12, 0x8896a8, 0xb5bfcc);
    grid.material.transparent = true; grid.material.opacity = 0.55;
    // GridHelper lies in XZ (normal +Y): rotate +Y onto d
    grid.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d);
    const cProj = c.clone().addScaledVector(d, lo - c.dot(d));
    grid.position.copy(cProj).addScaledVector(d, -this.size * 0.01);
    this.plate.add(grid);
    const arrow = new THREE.ArrowHelper(d, cProj.clone().addScaledVector(d, -this.size * 0.01).add(new THREE.Vector3()), this.size * 0.6, 0x4a5568, this.size * 0.12, this.size * 0.06);
    arrow.position.add(grid.position.clone().sub(cProj));
    // offset arrow to the plate corner so it does not hide the part
    const side = new THREE.Vector3(1, 0, 0); if (Math.abs(side.dot(d)) > 0.9) side.set(0, 1, 0);
    side.addScaledVector(d, -side.dot(d)).normalize();
    arrow.position.copy(cProj).addScaledVector(side, r * 0.85);
    this.plate.add(arrow);
  }

  // colors: Float32Array(nv*3)
  setColors(colors) {
    if (!this.mesh) return;
    const a = this.mesh.geometry.getAttribute('color');
    a.array.set(colors); a.needsUpdate = true;
  }
  setPositions(positions) {
    if (!this.mesh) return;
    const a = this.mesh.geometry.getAttribute('position');
    a.array.set(positions); a.needsUpdate = true;
    this.mesh.geometry.computeBoundingSphere();
  }

  // Voxel (FE mesh) view
  setVoxelMesh(pos, quads, colors) {
    if (this.voxelMesh) { this.scene.remove(this.voxelMesh); this.voxelMesh.geometry.dispose(); }
    const nq = quads.length / 4;
    const idx = new Uint32Array(nq * 6);
    for (let q = 0; q < nq; q++) {
      const a = quads[4 * q], b = quads[4 * q + 1], c = quads[4 * q + 2], d = quads[4 * q + 3];
      idx.set([a, b, c, a, c, d], q * 6);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeVertexNormals();
    this.voxelMesh = new THREE.Mesh(g, this.material);
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(g, 30), new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.18 }));
    this.voxelMesh.add(edges);
    this.scene.add(this.voxelMesh);
  }
  showVoxel(on) {
    if (this.voxelMesh) this.voxelMesh.visible = on;
    if (this.mesh) this.mesh.visible = !on || !this.voxelMesh;
  }

  // ---- glyphs ----
  clearGlyphs() { this.glyphs.clear(); }
  addArrow(origin, dir, color, len, headAtOrigin = true) {
    const d = new THREE.Vector3(...dir).normalize();
    const L = len || this.size * 0.35;
    const o = new THREE.Vector3(...origin);
    const start = headAtOrigin ? o.clone().addScaledVector(d, -L) : o;
    this.glyphs.add(new THREE.ArrowHelper(d, start, L, color, L * 0.28, L * 0.14));
  }
  addTwist(origin, axis, color, sign = 1) {
    const a = new THREE.Vector3(...axis).normalize();
    const r = this.size * 0.18;
    const curve = new THREE.EllipseCurve(0, 0, r, r, 0, Math.PI * 1.5, sign < 0);
    const pts = curve.getPoints(40).map(p => new THREE.Vector3(p.x, p.y, 0));
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color, linewidth: 2 }));
    const grp = new THREE.Group(); grp.add(line);
    const end = pts[pts.length - 1], prev = pts[pts.length - 3];
    const tan = end.clone().sub(prev).normalize();
    grp.add(new THREE.ArrowHelper(tan, end.clone().addScaledVector(tan, -r * 0.01), r * 0.35, color, r * 0.35, r * 0.2));
    grp.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), a);
    grp.position.set(...origin);
    this.glyphs.add(grp);
    this.addArrow(origin, axis, color, this.size * 0.3, false);
  }

  // ---- markers (HTML labels pinned to 3D points) ----
  setMarkers(list, overlay) {
    for (const m of this.markers) { m.el.remove(); this.scene.remove(m.obj); }
    this.markers = [];
    for (const m of list) {
      const el = document.createElement('div'); el.className = 'marker'; el.textContent = m.label;
      overlay.appendChild(el);
      const obj = new THREE.Mesh(new THREE.SphereGeometry(this.size * 0.018, 12, 12), new THREE.MeshBasicMaterial({ color: m.color || 0x111111, depthTest: false }));
      obj.renderOrder = 10;
      obj.position.set(...m.pos); this.scene.add(obj);
      this.markers.push({ el, obj, pos: new THREE.Vector3(...m.pos) });
    }
  }
  _updateMarkers() {
    if (!this.markers.length) return;
    const w = this.container.clientWidth, h = this.container.clientHeight;
    for (const m of this.markers) {
      const p = m.obj.position.clone().project(this.camera);
      m.el.style.transform = `translate(${(p.x + 1) / 2 * w + 8}px, ${(1 - p.y) / 2 * h - 10}px)`;
      m.el.style.display = p.z < 1 ? '' : 'none';
    }
  }
  setMarkerPositions(fn) { for (const m of this.markers) m.obj.position.copy(fn(m.pos)); }

  _click(e) {
    const target = this.voxelMesh?.visible ? this.voxelMesh : this.mesh;
    if (!target) return;
    const r = this.renderer.domElement.getBoundingClientRect();
    const v = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(v, this.camera);
    const hit = this.raycaster.intersectObject(target, false)[0];
    if (!hit) return;
    if (target === this.mesh && this.onPick) this.onPick(hit.faceIndex, hit.point.toArray(), e);
    if (this.onProbe) this.onProbe(hit, target === this.voxelMesh, e);
  }
  screenshot() { this.renderer.render(this.scene, this.camera); return this.renderer.domElement.toDataURL('image/png'); }
}
