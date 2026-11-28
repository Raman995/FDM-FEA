// Simple closed-mesh generators used for samples and verification tests.
export function box(x0, y0, z0, x1, y1, z1) {
  const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 4, 7, 3]];
  return quadsToTris(v, quads);
}
function quadsToTris(v, quads) {
  const out = [];
  for (const [a, b, c, d] of quads) out.push(...v[a], ...v[b], ...v[c], ...v[a], ...v[c], ...v[d]);
  return out;
}
// Extrude a simple polygon (CCW, in XY) from z0 to z1, optionally with circular holes.
// Triangulation by ear clipping (outer polygon must be simple; holes not supported here).
export function extrude(poly, z0, z1) {
  const tris = [];
  const idx = earClip(poly);
  for (const [a, b, c] of idx) {
    tris.push(poly[a][0], poly[a][1], z1, poly[b][0], poly[b][1], z1, poly[c][0], poly[c][1], z1);
    tris.push(poly[a][0], poly[a][1], z0, poly[c][0], poly[c][1], z0, poly[b][0], poly[b][1], z0);
  }
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    tris.push(p[0], p[1], z0, q[0], q[1], z0, q[0], q[1], z1, p[0], p[1], z0, q[0], q[1], z1, p[0], p[1], z1);
  }
  return tris;
}
function earClip(poly) {
  const ids = poly.map((_, i) => i); const out = [];
  const area = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  let guard = 0;
  while (ids.length > 3 && guard++ < 10000) {
    let clipped = false;
    for (let k = 0; k < ids.length; k++) {
      const ia = ids[(k + ids.length - 1) % ids.length], ib = ids[k], ic = ids[(k + 1) % ids.length];
      const a = poly[ia], b = poly[ib], c = poly[ic];
      if (area(a, b, c) <= 1e-12) continue;
      let inside = false;
      for (const j of ids) {
        if (j === ia || j === ib || j === ic) continue;
        const p = poly[j];
        if (area(a, b, p) >= 0 && area(b, c, p) >= 0 && area(c, a, p) >= 0) { inside = true; break; }
      }
      if (inside) continue;
      out.push([ia, ib, ic]); ids.splice(k, 1); clipped = true; break;
    }
    if (!clipped) break;
  }
  if (ids.length === 3) out.push(ids);
  return out;
}
// Cylinder along z (or tube when ri > 0)
export function cylinder(r, z0, z1, seg = 64, ri = 0) {
  const t = [];
  for (let i = 0; i < seg; i++) {
    const a0 = 2 * Math.PI * i / seg, a1 = 2 * Math.PI * (i + 1) / seg;
    const p0 = [r * Math.cos(a0), r * Math.sin(a0)], p1 = [r * Math.cos(a1), r * Math.sin(a1)];
    t.push(p0[0], p0[1], z0, p1[0], p1[1], z0, p1[0], p1[1], z1, p0[0], p0[1], z0, p1[0], p1[1], z1, p0[0], p0[1], z1);
    if (ri > 0) {
      const q0 = [ri * Math.cos(a0), ri * Math.sin(a0)], q1 = [ri * Math.cos(a1), ri * Math.sin(a1)];
      t.push(q1[0], q1[1], z0, q0[0], q0[1], z0, q0[0], q0[1], z1, q1[0], q1[1], z0, q0[0], q0[1], z1, q1[0], q1[1], z1);
      t.push(q0[0], q0[1], z1, p0[0], p0[1], z1, p1[0], p1[1], z1, q0[0], q0[1], z1, p1[0], p1[1], z1, q1[0], q1[1], z1);
      t.push(q0[0], q0[1], z0, p1[0], p1[1], z0, p0[0], p0[1], z0, q0[0], q0[1], z0, q1[0], q1[1], z0, p1[0], p1[1], z0);
    } else {
      t.push(0, 0, z1, p0[0], p0[1], z1, p1[0], p1[1], z1);
      t.push(0, 0, z0, p1[0], p1[1], z0, p0[0], p0[1], z0);
    }
  }
  return t;
}
// Rectangular plate with a through hole (along z) of radius rh centred at (cx, cy).
export function plateWithHole(w, h, t, cx, cy, rh, seg = 48) {
  // Build as ring of quads between the outer rectangle (sampled at seg points) and the circle.
  const out = [];
  const outer = [], inner = [];
  for (let i = 0; i < seg; i++) {
    const a = 2 * Math.PI * i / seg;
    const dx = Math.cos(a), dy = Math.sin(a);
    // ray from centre to rectangle boundary
    const tx = dx > 0 ? (w - cx) / dx : dx < 0 ? -cx / dx : Infinity;
    const ty = dy > 0 ? (h - cy) / dy : dy < 0 ? -cy / dy : Infinity;
    const tt = Math.min(tx, ty);
    outer.push([cx + dx * tt, cy + dy * tt]);
    inner.push([cx + rh * dx, cy + rh * dy]);
  }
  // insert exact rectangle corners to keep the outline rectangular
  const ring = [];
  const corners = [[w, h], [0, h], [0, 0], [w, 0]];
  for (let i = 0; i < seg; i++) {
    ring.push({ o: outer[i], i: inner[i] });
  }
  for (let i = 0; i < seg; i++) {
    const a = ring[i], b = ring[(i + 1) % seg];
    const segPts = [a.o];
    // corner between a.o and b.o?
    for (const c of corners) {
      const ang = x => Math.atan2(x[1] - cy, x[0] - cx);
      let a0 = ang(a.o), a1 = ang(b.o), ac = ang(c);
      const norm = v => (v - a0 + 4 * Math.PI) % (2 * Math.PI);
      if (norm(ac) > 1e-9 && norm(ac) < norm(a1) - 1e-9) segPts.push(c);
    }
    segPts.push(b.o);
    // fan from inner points
    const ia = a.i, ib = b.i;
    // top (z=t) and bottom (z=0)
    const quadTop = (p, q, r) => out.push(p[0], p[1], t, q[0], q[1], t, r[0], r[1], t);
    const quadBot = (p, q, r) => out.push(p[0], p[1], 0, r[0], r[1], 0, q[0], q[1], 0);
    for (let k = 0; k < segPts.length - 1; k++) { quadTop(ia, segPts[k], segPts[k + 1]); quadBot(ia, segPts[k], segPts[k + 1]); }
    quadTop(ia, segPts[segPts.length - 1], ib); quadBot(ia, segPts[segPts.length - 1], ib);
    for (let k = 0; k < segPts.length - 1; k++) {
      const p = segPts[k], q = segPts[k + 1];
      out.push(p[0], p[1], 0, q[0], q[1], 0, q[0], q[1], t, p[0], p[1], 0, q[0], q[1], t, p[0], p[1], t);
    }
    out.push(ib[0], ib[1], 0, ia[0], ia[1], 0, ia[0], ia[1], t, ib[0], ib[1], 0, ia[0], ia[1], t, ib[0], ib[1], t);
  }
  return out;
}
export function translate(tris, dx, dy, dz) { const o = tris.slice(); for (let i = 0; i < o.length; i += 3) { o[i] += dx; o[i + 1] += dy; o[i + 2] += dz; } return o; }
