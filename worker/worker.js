// Cloudflare Worker for FDM-FEA (free tier is plenty).
// Holds the Onshape OAuth client secret and relays API calls, because:
//   * Onshape's token endpoint needs the client secret, which must never be in a public web page;
//   * the Onshape REST API does not send CORS headers for third-party web pages.
//
// Settings -> Variables and Secrets (in the Cloudflare dashboard):
//   ONSHAPE_CLIENT_ID      (text)    your OAuth client ID
//   ONSHAPE_CLIENT_SECRET  (secret)  your OAuth client secret
//   ALLOWED_ORIGIN         (text)    e.g. https://raman995.github.io  (comma-separate several; add http://localhost:3000 for local dev)
// Optional: ONSHAPE_API (default https://cad.onshape.com), ONSHAPE_OAUTH (default https://oauth.onshape.com)

// Only these read-only API calls are relayed, so the worker cannot be used as an open proxy.
const ALLOWED_API = [
  /^\/api\/v\d+\/documents\/d\/[0-9a-f]{24}\/[wvm]\/[0-9a-f]{24}\/elements$/,
  /^\/api\/v\d+\/parts\/d\/[0-9a-f]{24}\/[wvm]\/[0-9a-f]{24}\/e\/[0-9a-f]{24}$/,
  /^\/api\/v\d+\/parts\/d\/[0-9a-f]{24}\/[wvm]\/[0-9a-f]{24}\/e\/[0-9a-f]{24}\/partid\/[^/]+\/stl$/,
  /^\/api\/v\d+\/partstudios\/d\/[0-9a-f]{24}\/[wvm]\/[0-9a-f]{24}\/e\/[0-9a-f]{24}\/stl$/,
  // face IDs, so faces picked in Onshape's graphics area map onto the analysis mesh
  /^\/api\/v\d+\/partstudios\/d\/[0-9a-f]{24}\/[wvm]\/[0-9a-f]{24}\/e\/[0-9a-f]{24}\/(tessellatedfaces|bodydetails)$/,
  /^\/api\/v\d+\/users\/sessioninfo$/,
];

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    // Accept "https://raman995.github.io", "https://raman995.github.io/" or even the full Pages URL.
    const toOrigin = v => { try { return new URL(v.trim()).origin; } catch { return v.trim().replace(/\/+$/, ''); } };
    const allowed = (env.ALLOWED_ORIGIN || '').split(',').map(toOrigin).filter(Boolean);
    const okOrigin = allowed.includes(origin);
    const cors = {
      // Echo the caller's origin even when it is refused, so the app can show the reason instead of "Failed to fetch".
      'Access-Control-Allow-Origin': origin || '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    const url0 = new URL(request.url);
    if (url0.pathname === '/' && request.method === 'GET') {
      // health check you can open in a browser
      return new Response(JSON.stringify({ ok: true, service: 'FDM-FEA Onshape relay', version: 3, configured: !!(env.ONSHAPE_CLIENT_ID && env.ONSHAPE_CLIENT_SECRET), allowedOrigins: allowed }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!okOrigin) return new Response(JSON.stringify({ error: `Origin ${origin || '(none)'} is not allowed. Set the Worker variable ALLOWED_ORIGIN to ${origin || 'your GitHub Pages origin'} (currently: ${allowed.join(', ') || 'not set'}).` }), { status: 403, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (!env.ONSHAPE_CLIENT_ID || !env.ONSHAPE_CLIENT_SECRET) return new Response(JSON.stringify({ error: 'The Worker is missing ONSHAPE_CLIENT_ID or ONSHAPE_CLIENT_SECRET (Settings -> Variables and Secrets).' }), { status: 500, headers: { ...cors, 'Content-Type': 'application/json' } });
    const url = new URL(request.url);
    const API = env.ONSHAPE_API || 'https://cad.onshape.com';
    const OAUTH = env.ONSHAPE_OAUTH || 'https://oauth.onshape.com';
    const reply = (body, status = 200, type = 'application/json') =>
      new Response(typeof body === 'string' || body instanceof ArrayBuffer ? body : JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': type, 'Cache-Control': 'no-store' } });

    try {
      // ---- OAuth token exchange / refresh ----
      if (url.pathname === '/token' && request.method === 'POST') {
        const b = await request.json();
        const form = new URLSearchParams({ client_id: env.ONSHAPE_CLIENT_ID, client_secret: env.ONSHAPE_CLIENT_SECRET });
        if (b.refresh_token) { form.set('grant_type', 'refresh_token'); form.set('refresh_token', b.refresh_token); }
        else if (b.code && b.redirect_uri) { form.set('grant_type', 'authorization_code'); form.set('code', b.code); form.set('redirect_uri', b.redirect_uri); }
        else return reply({ error: 'Send {code, redirect_uri} or {refresh_token}' }, 400);
        const r = await fetch(`${OAUTH}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form });
        const text = await r.text();
        return reply(text, r.status);
      }
      // ---- read-only Onshape API relay ----
      if (url.pathname.startsWith('/api/') && request.method === 'GET') {
        if (!ALLOWED_API.some(re => re.test(url.pathname))) return reply({ error: 'API path not allowed by this worker' }, 403);
        const auth = request.headers.get('Authorization') || '';
        if (!auth.startsWith('Bearer ')) return reply({ error: 'Missing Bearer token' }, 401);
        let target = API + url.pathname + url.search;
        const accept = url.pathname.endsWith('/stl') ? 'application/octet-stream' : 'application/json';
        for (let hop = 0; hop < 5; hop++) {
          const r = await fetch(target, { headers: { Authorization: auth, Accept: accept }, redirect: 'manual' });
          const loc = r.headers.get('Location');
          if (r.status >= 300 && r.status < 400 && loc) { target = new URL(loc, target).toString(); continue; }
          return new Response(r.body, { status: r.status, headers: { ...cors, 'Content-Type': r.headers.get('Content-Type') || accept, 'Cache-Control': 'no-store' } });
        }
        return reply({ error: 'Too many redirects' }, 502);
      }
      return reply({ error: 'Not found' }, 404);
    } catch (err) {
      return reply({ error: String(err.message || err) }, 500);
    }
  },
};
