// 3DStress server: serves the web app and proxies the Onshape REST API.
// Zero dependencies - run with `node server.js` (Node 18+).
//
// Authentication modes (configure in .env, see README):
//   1. OAuth2 (for an Onshape App Store / private app running inside Onshape)
//      ONSHAPE_CLIENT_ID, ONSHAPE_CLIENT_SECRET, ONSHAPE_REDIRECT_URI
//   2. API keys (simplest for personal use / development)
//      ONSHAPE_ACCESS_KEY, ONSHAPE_SECRET_KEY
//   3. Neither - the app still works in local STL-upload mode.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.join(__dirname, '.env'));

const PORT = +(process.env.PORT || 3000);
const API = (process.env.ONSHAPE_API_URL || 'https://cad.onshape.com').replace(/\/$/, '');
const OAUTH = (process.env.ONSHAPE_OAUTH_URL || 'https://oauth.onshape.com').replace(/\/$/, '');
const CLIENT_ID = process.env.ONSHAPE_CLIENT_ID || '';
const CLIENT_SECRET = process.env.ONSHAPE_CLIENT_SECRET || '';
const REDIRECT_URI = process.env.ONSHAPE_REDIRECT_URI || '';
const ACCESS_KEY = process.env.ONSHAPE_ACCESS_KEY || '';
const SECRET_KEY = process.env.ONSHAPE_SECRET_KEY || '';
const MODE = CLIENT_ID && CLIENT_SECRET ? 'oauth' : (ACCESS_KEY && SECRET_KEY ? 'apikey' : 'none');

// In-memory OAuth sessions: sessionKey -> { access_token, refresh_token, expires }
const sessions = new Map();
const pendingStates = new Map();

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.stl': 'model/stl', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function send(res, code, body, headers = {}) {
  res.writeHead(code, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
const json = (res, code, obj) => send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json' });

function serveStatic(req, res, urlPath) {
  const rel = decodeURIComponent(urlPath === '/' ? '/index.html' : urlPath);
  const file = path.normalize(path.join(__dirname, 'public', rel));
  if (!file.startsWith(path.join(__dirname, 'public'))) return send(res, 403, 'Forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- Onshape API calls ----------
async function authHeader(req) {
  if (MODE === 'apikey') return 'Basic ' + Buffer.from(`${ACCESS_KEY}:${SECRET_KEY}`).toString('base64');
  if (MODE === 'oauth') {
    const key = req.headers['x-app-session'];
    const s = key && sessions.get(key);
    if (!s) return null;
    if (Date.now() > s.expires - 60_000 && s.refresh_token) await refresh(s);
    return 'Bearer ' + s.access_token;
  }
  return null;
}

async function refresh(s) {
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: s.refresh_token, client_id: CLIENT_ID, client_secret: CLIENT_SECRET });
  const r = await fetch(`${OAUTH}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  if (!r.ok) throw new Error('Token refresh failed: ' + r.status);
  const t = await r.json();
  s.access_token = t.access_token; if (t.refresh_token) s.refresh_token = t.refresh_token;
  s.expires = Date.now() + (t.expires_in || 3600) * 1000;
}

// Onshape sometimes answers 307 to a regional host; re-send auth explicitly on redirect.
async function onshapeFetch(auth, urlPath, accept = 'application/json') {
  let url = urlPath.startsWith('http') ? urlPath : API + urlPath;
  for (let hop = 0; hop < 5; hop++) {
    const r = await fetch(url, { headers: { Authorization: auth, Accept: accept }, redirect: 'manual' });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { url = new URL(r.headers.get('location'), url).toString(); continue; }
    return r;
  }
  throw new Error('Too many redirects from Onshape');
}

const ID = /^[0-9a-fA-F]{24}$/;
function docPath(q) {
  const d = q.get('documentId'), wvm = (q.get('wvm') || 'w').toLowerCase(), wvmid = q.get('wvmid'), e = q.get('elementId');
  if (!ID.test(d || '') || !['w', 'v', 'm'].includes(wvm) || !ID.test(wvmid || '') || !ID.test(e || '')) throw Object.assign(new Error('Missing or invalid documentId / wvm / wvmid / elementId'), { code: 400 });
  return `/d/${d}/${wvm}/${wvmid}/e/${e}`;
}

async function handleApi(req, res, url) {
  const q = url.searchParams;
  if (url.pathname === '/api/config') {
    const authed = MODE === 'apikey' || (MODE === 'oauth' && sessions.has(req.headers['x-app-session'] || ''));
    return json(res, 200, { mode: MODE, authenticated: authed, apiUrl: API });
  }
  const auth = await authHeader(req);
  if (!auth) return json(res, 401, { error: MODE === 'none' ? 'Onshape credentials are not configured on the server (see README). Use "Open STL" instead.' : 'Not signed in to Onshape.' });
  if (url.pathname === '/api/onshape/elements') {
    const d = q.get('documentId'), wvm = (q.get('wvm') || 'w').toLowerCase(), wvmid = q.get('wvmid');
    if (!ID.test(d || '') || !['w', 'v', 'm'].includes(wvm) || !ID.test(wvmid || '')) return json(res, 400, { error: 'Missing or invalid documentId / wvm / wvmid' });
    const r = await onshapeFetch(auth, `/api/v6/documents/d/${d}/${wvm}/${wvmid}/elements?elementType=PARTSTUDIO`);
    if (!r.ok) return json(res, r.status, { error: `Onshape: ${r.status} ${await r.text()}` });
    const els = await r.json();
    return json(res, 200, els.map(e => ({ id: e.id, name: e.name })));
  }
  if (url.pathname === '/api/onshape/parts') {
    const r = await onshapeFetch(auth, `/api/v6/parts${docPath(q)}?withThumbnails=false&includePropertyDefaults=false`);
    if (!r.ok) return json(res, r.status, { error: `Onshape: ${r.status} ${await r.text()}` });
    const parts = await r.json();
    return json(res, 200, parts.filter(p => p.bodyType === 'solid' || !p.bodyType).map(p => ({
      partId: p.partId, name: p.name, material: p.material?.displayName || p.material?.id || null,
    })));
  }
  if (url.pathname === '/api/onshape/stl') {
    const pid = q.get('partId');
    const params = new URLSearchParams({ mode: 'binary', units: 'millimeter', grouping: 'true', scale: '1',
      angleTolerance: q.get('angleTolerance') || '0.0872664626', chordTolerance: q.get('chordTolerance') || '0.02', minFacetWidth: '0.05' });
    if (q.get('configuration')) params.set('configuration', q.get('configuration'));
    const p = pid ? `/api/v6/parts${docPath(q)}/partid/${encodeURIComponent(pid)}/stl?${params}` : `/api/v6/partstudios${docPath(q)}/stl?${params}`;
    const r = await onshapeFetch(auth, p, 'application/octet-stream');
    if (!r.ok) return json(res, r.status, { error: `Onshape STL export: ${r.status} ${await r.text()}` });
    const buf = Buffer.from(await r.arrayBuffer());
    return send(res, 200, buf, { 'Content-Type': 'application/octet-stream' });
  }
  return json(res, 404, { error: 'Unknown API route' });
}

// ---------- OAuth (popup flow - works inside the Onshape iframe without third-party cookies) ----------
function handleOAuth(req, res, url) {
  if (url.pathname === '/oauth/login') {
    if (MODE !== 'oauth') return send(res, 400, 'OAuth is not configured (set ONSHAPE_CLIENT_ID / ONSHAPE_CLIENT_SECRET).');
    const state = crypto.randomBytes(16).toString('hex');
    pendingStates.set(state, Date.now());
    const p = new URLSearchParams({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, state });
    return send(res, 302, '', { Location: `${OAUTH}/oauth/authorize?${p}` });
  }
  if (url.pathname === '/oauth/callback') {
    const code = url.searchParams.get('code'), state = url.searchParams.get('state');
    if (!code || !state || !pendingStates.has(state)) return send(res, 400, 'Invalid OAuth callback (state mismatch). Close this window and try again.');
    pendingStates.delete(state);
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: REDIRECT_URI });
    fetch(`${OAUTH}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body })
      .then(async r => {
        if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
        const t = await r.json();
        const key = crypto.randomBytes(24).toString('hex');
        sessions.set(key, { access_token: t.access_token, refresh_token: t.refresh_token, expires: Date.now() + (t.expires_in || 3600) * 1000 });
        send(res, 200, `<!doctype html><meta charset="utf-8"><title>Signed in</title><body style="font-family:sans-serif">Signed in to Onshape. You can close this window.
<script>try{(window.opener||window.parent).postMessage({type:'3dstress-auth',session:${JSON.stringify(key)}}, location.origin);}catch(e){}
try{sessionStorage.setItem('3dstress-session',${JSON.stringify(key)});}catch(e){}
setTimeout(()=>{ if (window.opener) window.close(); else location.href='/'+(sessionStorage.getItem('3dstress-return')||''); },600);</script>`, { 'Content-Type': 'text/html' });
      })
      .catch(err => send(res, 500, 'OAuth token exchange failed: ' + err.message));
    return;
  }
  send(res, 404, 'Not found');
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  // Allow framing by Onshape.
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://*.onshape.com");
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/oauth/')) return handleOAuth(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return serveStatic(req, res, url.pathname);
  } catch (err) {
    console.error(err);
    json(res, err.code || 500, { error: err.message });
  }
}

const cert = process.env.SSL_CERT, key = process.env.SSL_KEY;
const server = cert && key
  ? https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, handler)
  : http.createServer(handler);
server.listen(PORT, () => {
  console.log(`3DStress running at ${cert && key ? 'https' : 'http'}://localhost:${PORT}  (Onshape auth mode: ${MODE})`);
});
