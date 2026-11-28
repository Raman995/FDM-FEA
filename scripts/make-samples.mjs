// Generates the sample STL files in public/samples. Run: npm run samples
import fs from 'node:fs';
import { box, extrude, cylinder, plateWithHole } from '../public/js/fea/shapes.js';
import { writeBinarySTL, meshVolume } from '../public/js/fea/geometry.js';

const out = new URL('../public/samples/', import.meta.url);
fs.mkdirSync(out, { recursive: true });
const write = (name, tris) => {
  const f = new Float32Array(tris);
  fs.writeFileSync(new URL(name, out), Buffer.from(writeBinarySTL(f)));
  console.log(name, f.length / 9, 'triangles, volume', meshVolume(f).toFixed(1), 'mm^3');
};
write('cantilever-bar.stl', box(0, 0, 0, 100, 12, 12));
// L bracket: vertical leg 60 tall, horizontal leg 50 long, 5 mm thick, 20 mm wide (extruded along y)
const L = [[0, 0], [50, 0], [50, 5], [5, 5], [5, 60], [0, 60]];
const lb = extrude(L, 0, 20); // polygon in XY, extruded along Z; rotate so the L lies in XZ
const lbr = []; for (let i = 0; i < lb.length; i += 3) lbr.push(lb[i], -lb[i + 2] + 20, lb[i + 1]);
// rotation (x, y, z) -> (x, -z, y) is a proper rotation, so orientation is preserved
write('l-bracket.stl', lbr);
write('shaft.stl', cylinder(6, 0, 60, 96));
write('plate-with-hole.stl', plateWithHole(80, 30, 5, 62, 15, 6, 64));
