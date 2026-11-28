// Local development server: serves the static app at http://localhost:3000.
// (In production the app is plain static files on GitHub Pages - no server needed.)
// Zero dependencies: `npm start` (Node 18+).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const PORT = +(process.env.PORT || 3000);
const PUBLIC = ['index.html', 'oauth-callback.html', 'config.js', 'css/', 'js/', 'samples/', 'docs/', 'test/gpu-check.html'];
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.stl': 'model/stl', '.png': 'image/png', '.svg': 'image/svg+xml' };

http.createServer((req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
  const file = path.normalize(path.join(root, rel));
  if (!file.startsWith(root) || !PUBLIC.some(p => rel === p || (p.endsWith('/') && rel.startsWith(p)))) { res.writeHead(404); return res.end('Not found'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}).listen(PORT, () => console.log(`FDM-FEA running at http://localhost:${PORT}`));
