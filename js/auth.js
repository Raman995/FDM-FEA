// Browser-side Onshape OAuth (authorization-code flow). The code is exchanged for tokens by
// the Cloudflare Worker, which holds the client secret; tokens are kept in this browser only.
const cfg = () => window.FDMFEA_CONFIG || {};
const TOKENS = 'fdmfea-tokens', STATE = 'fdmfea-oauth-state', RETURN = 'fdmfea-oauth-return';
const store = {
  get(k, s = localStorage) { try { return s.getItem(k); } catch { return null; } },
  set(k, v, s = localStorage) { try { s.setItem(k, v); } catch {} },
  del(k, s = localStorage) { try { s.removeItem(k); } catch {} },
};

export const isConfigured = () => !!(cfg().clientId && cfg().workerUrl);
export const workerUrl = () => (cfg().workerUrl || '').replace(/\/$/, '');
export function redirectUri() { return cfg().redirectUri || new URL('oauth-callback.html', location.href).toString().split('?')[0]; }

function randomState() { const a = new Uint8Array(16); crypto.getRandomValues(a); return [...a].map(b => b.toString(16).padStart(2, '0')).join(''); }
function authorizeUrl(state) {
  const p = new URLSearchParams({ response_type: 'code', client_id: cfg().clientId, redirect_uri: redirectUri(), state });
  return `${(cfg().oauthUrl || 'https://oauth.onshape.com').replace(/\/$/, '')}/oauth/authorize?${p}`;
}

// Sign in by navigating this frame (works inside the Onshape panel); comes back to the same URL.
export function signInHere() {
  const state = randomState();
  store.set(STATE, state, sessionStorage); store.set(RETURN, location.href, sessionStorage);
  location.href = authorizeUrl(state);
}
// Sign in through a pop-up window; resolves when tokens are stored.
export function signInPopup() {
  const state = randomState();
  const w = window.open(authorizeUrl(state), 'fdmfea-oauth', 'width=520,height=700');
  if (!w) return Promise.reject(new Error('The pop-up was blocked. Allow pop-ups or use "Sign in" instead.'));
  return new Promise((resolve, reject) => {
    const onMsg = async e => {
      if (e.origin !== location.origin || e.data?.type !== 'fdmfea-oauth') return;
      window.removeEventListener('message', onMsg);
      if (e.data.error) return reject(new Error(e.data.error));
      if (e.data.state !== state) return reject(new Error('Sign-in state mismatch, please try again.'));
      try { await exchangeCode(e.data.code); resolve(); } catch (err) { reject(err); }
    };
    window.addEventListener('message', onMsg);
  });
}

// fetch() that turns a bare network/CORS failure into an explanation the user can act on.
export async function workerFetch(path, init) {
  const url = workerUrl() + path;
  try { return await fetch(url, init); }
  catch (err) {
    throw new Error(`Could not reach the sign-in Worker (${err.message}). Open ${workerUrl()}/ in a new browser tab: it should show {"ok":true, "version":2, …}. ` +
      `If it shows "Hello World" or an error page, paste worker/worker.js into the Worker again and click Deploy. ` +
      `If it loads, check that ALLOWED_ORIGIN is ${location.origin} and that workerUrl in config.js is exactly the Worker URL.`);
  }
}

async function tokenRequest(body) {
  const r = await workerFetch('/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await r.text();
  let t; try { t = JSON.parse(text); } catch { t = { error: text }; }
  if (!r.ok || !t.access_token) throw new Error(`Onshape sign-in failed (${r.status}): ${t.error_description || t.error || text}`.slice(0, 300));
  const prev = loadTokens() || {};
  const tokens = { access_token: t.access_token, refresh_token: t.refresh_token || prev.refresh_token, expires: Date.now() + (t.expires_in || 3600) * 1000 };
  store.set(TOKENS, JSON.stringify(tokens));
  return tokens;
}
export const exchangeCode = code => tokenRequest({ code, redirect_uri: redirectUri() });
export function loadTokens() { try { return JSON.parse(store.get(TOKENS) || 'null'); } catch { return null; } }
export function signOut() { store.del(TOKENS); }
export const isSignedIn = () => !!loadTokens()?.access_token;

async function accessToken(forceRefresh = false) {
  let t = loadTokens();
  if (!t) throw Object.assign(new Error('Not signed in to Onshape.'), { signin: true });
  if (forceRefresh || Date.now() > t.expires - 60_000) {
    if (!t.refresh_token) { signOut(); throw Object.assign(new Error('Onshape session expired. Sign in again.'), { signin: true }); }
    try { t = await tokenRequest({ refresh_token: t.refresh_token }); }
    catch { signOut(); throw Object.assign(new Error('Onshape session expired. Sign in again.'), { signin: true }); }
  }
  return t.access_token;
}

// GET an Onshape REST path (e.g. /api/v6/parts/d/...) through the worker.
export async function apiGet(path, binary = false) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await accessToken(attempt > 0);
    const r = await workerFetch(path, { headers: { Authorization: `Bearer ${token}` } });
    if (r.status === 401 && attempt === 0) continue;
    if (!r.ok) { const txt = await r.text(); let m = txt; try { m = JSON.parse(txt).error || txt; } catch {} throw new Error(`Onshape ${r.status}: ${String(m).slice(0, 300)}`); }
    return binary ? r.arrayBuffer() : r.json();
  }
}

// Called by oauth-callback.html
export async function handleCallback() {
  const q = new URLSearchParams(location.search);
  const code = q.get('code'), state = q.get('state'), error = q.get('error_description') || q.get('error');
  let opener = null;
  try { if (window.opener && window.opener.location.origin === location.origin) opener = window.opener; } catch {}
  if (opener) { opener.postMessage({ type: 'fdmfea-oauth', code, state, error }, location.origin); window.close(); return 'Signed in. You can close this window.'; }
  if (error) throw new Error(error);
  if (!code || state !== store.get(STATE, sessionStorage)) throw new Error('Sign-in state mismatch. Go back and click "Sign in" again.');
  store.del(STATE, sessionStorage);
  await exchangeCode(code);
  const back = store.get(RETURN, sessionStorage) || new URL('./', location.href).toString();
  store.del(RETURN, sessionStorage);
  location.replace(back);
  return 'Signed in, returning to the app…';
}
