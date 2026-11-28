// Onshape integration: runs entirely in the browser. Reads the document context from the
// extension URL, signs in with OAuth (via auth.js), follows the selection in Onshape's own
// graphics area (client messaging), and exports the selected part as STL.
import { isConfigured, isSignedIn, signInHere, signInPopup, signOut, apiGet } from './auth.js';

const $ = id => document.getElementById(id);
const ID = /^[0-9a-f]{24}$/i;
const ONSHAPE_ORIGIN = /^https:\/\/[a-z0-9.-]+\.onshape\.com$/i;

// A query value Onshape did not fill in arrives as the literal placeholder, e.g. "{$documentId}".
const clean = v => (v && !v.includes('{$') && v !== 'undefined' && v !== 'null' ? v : null);

// Reads the document context from the URL. Tolerant of the ways an Action URL gets mangled:
// "&amp;" pasted instead of "&", other parameter spellings (workspaceId, wvmId, did ...), any case,
// and an Onshape document URL (…/documents/<d>/w/<w>/e/<e>) anywhere in the address.
export function readContext(href = location.href) {
  const u = new URL(href);
  const params = new Map();
  const add = str => {
    for (const [k, v] of new URLSearchParams(str.replace(/&amp;/gi, '&'))) {
      const key = k.replace(/^(amp;)+/i, '').toLowerCase().replace(/[^a-z]/g, '');
      if (!params.has(key) && clean(v)) params.set(key, clean(v));
    }
  };
  add(u.search); if (u.hash.includes('=')) add(u.hash.slice(1));
  const get = (...names) => { for (const n of names) { const v = params.get(n.toLowerCase()); if (v) return v; } return null; };
  const wvmRaw = (get('workspaceOrVersion', 'wvm', 'wv') || '').toLowerCase();
  const wid = get('workspaceId', 'wid', 'w'), vid = get('versionId', 'vid', 'v'), mid = get('microversionId', 'mid', 'm');
  let wvmid = get('workspaceOrVersionId', 'wvmid', 'wvid') || wid || vid || mid;
  let wvm = wvmRaw.startsWith('v') ? 'v' : wvmRaw.startsWith('m') ? 'm' : wvmRaw.startsWith('w') ? 'w'
    : wid ? 'w' : vid ? 'v' : mid ? 'm' : 'w';
  let documentId = get('documentId', 'did', 'd', 'docId'), elementId = get('elementId', 'eid', 'e', 'tabId');
  const m = decodeURIComponent(href).match(/documents?\/([0-9a-f]{24})\/([wvm])\/([0-9a-f]{24})(?:\/e\/([0-9a-f]{24}))?/i);
  if (m && !ID.test(documentId || '')) { documentId = m[1]; wvm = m[2].toLowerCase(); wvmid = m[3]; elementId = elementId || m[4] || null; }
  return { documentId, wvm, wvmid, elementId, partId: get('partId', 'pid') };
}
const validCtx = c => ID.test(c?.documentId || '') && ID.test(c?.wvmid || '');

// Where Onshape runs (needed to talk to it with postMessage). Use the URL parameter when there is
// one, otherwise the page that embeds us.
function detectServer(q) {
  const cands = [clean(q.get('server'))];
  try { cands.push(location.ancestorOrigins?.[0]); } catch {}
  try { if (document.referrer) cands.push(new URL(document.referrer).origin); } catch {}
  for (const c of cands) { try { const o = new URL(c).origin; if (ONSHAPE_ORIGIN.test(o)) return o; } catch {} }
  return window.parent !== window ? 'https://cad.onshape.com' : '';
}

// Pull entity IDs out of a SELECTION message. Onshape does not document the payload, so accept
// the shapes seen in practice: { selections: [{ selectionType, entityType, selectionId, ... }] }.
export function parseSelection(data) {
  const list = data.selections || data.selection || data.selectedEntities || data.entities || [];
  const out = [];
  for (const s of Array.isArray(list) ? list : [list]) {
    if (!s) continue;
    if (typeof s === 'string') { out.push({ id: s, type: '' }); continue; }
    const id = s.selectionId || s.deterministicId || s.entityId || s.id || s.partId || s.bodyId;
    const type = String(s.entityType || s.selectionType || s.type || '').toUpperCase();
    const bodyType = String(s.bodyType || '').toUpperCase();
    if (id) out.push({ id: String(id), type: bodyType && type !== 'FACE' ? 'BODY' : type, partId: s.partId || s.bodyId || null, raw: s });
  }
  return out;
}

export class Onshape {
  // onFaces(faceIds): the user selected these faces in Onshape (used for picking load/fixture faces).
  // onFaceMap(faces): Onshape face tessellation of the loaded part, to map faces to STL triangles.
  constructor({ onStatus, onSTL, onFaces, onFaceMap, onContext }) {
    Object.assign(this, { onStatus, onSTL, onFaces, onFaceMap, onContext });
    this.partFaces = new Map(); // faceId -> partId, for the current Part Studio
    this.loadedPart = undefined;
  }

  init() {
    const q = new URLSearchParams(location.search);
    this.ctx = readContext();
    this.ctxSource = 'URL';
    this.embedded = window.parent !== window;
    this.server = detectServer(q);
    // Remember the context for this panel, so it survives the sign-in round trip even if the
    // return address loses its parameters.
    if (validCtx(this.ctx)) { try { sessionStorage.setItem('fdmfea-ctx', JSON.stringify(this.ctx)); } catch {} }
    else if (this.embedded) {
      try { const saved = JSON.parse(sessionStorage.getItem('fdmfea-ctx') || 'null'); if (validCtx(saved)) { this.ctx = saved; this.ctxSource = 'saved from earlier in this tab'; } } catch {}
    }
    this.inOnshape = validCtx(this.ctx);
    window.addEventListener('message', e => this.onMessage(e));
    this.announce();
    $('os-signin').addEventListener('click', () => signInHere());
    $('os-signin-popup').addEventListener('click', async () => {
      try { await signInPopup(); this.start(); } catch (err) { this.onStatus(`<span style="color:var(--bad)">${err.message}</span>`); }
    });
    $('os-signout').addEventListener('click', () => { signOut(); this.start(); });
    $('os-load').addEventListener('click', () => this.loadSelected(true));
    $('os-part').addEventListener('change', () => this.loadSelected());
    $('os-element').addEventListener('change', () => this.listParts().then(() => this.loadSelected()).catch(err => this.fail(err)));
    $('os-url-load').addEventListener('click', () => this.loadFromUrl());
    this.onContext?.(this);
    this.start();
  }

  // Onshape only talks to an extension after it announces itself (applicationInit). After that it
  // sends a SELECTION message whenever the user selects something in the graphics area.
  announce() {
    // Announce even without document IDs: Onshape's replies may carry them (see onMessage).
    if (!this.embedded || !this.server) return;
    this.post('applicationInit');
    clearInterval(this.keepAlive);
    this.keepAlive = setInterval(() => this.post('keepAlive'), 4 * 60 * 1000);
  }
  post(messageName, extra = {}) {
    if (!this.embedded || !this.server) return;
    const { documentId, wvmid, elementId } = this.ctx;
    try { window.parent.postMessage({ documentId, workspaceId: wvmid, elementId, messageName, ...extra }, this.server); } catch {}
  }
  // Highlight faces in Onshape's own 3D view.
  highlight(faceIds) {
    if (!faceIds?.length) return false;
    this.post('requestSelectionHighlight', { messageId: 'fdmfea-' + Date.now(),
      selections: faceIds.map(id => ({ selectionType: 'ENTITY', entityType: 'FACE', selectionId: id })) });
    return this.embedded;
  }
  showBubble(message) { this.post('showMessageBubble', { message }); }

  onMessage(e) {
    if (!ONSHAPE_ORIGIN.test(e.origin) || !e.data || typeof e.data !== 'object') return;
    const name = e.data.messageName;
    if (!name) return;
    this.lastMessage = e.data;
    // No context in the URL: take it from Onshape's own messages if they carry it.
    if (!this.inOnshape) {
      const d = e.data, c = { documentId: d.documentId, wvm: d.versionId && !d.workspaceId ? 'v' : 'w', wvmid: d.workspaceId || d.versionId || d.workspaceOrVersionId, elementId: d.elementId, partId: null };
      if (validCtx(c)) {
        this.ctx = c; this.ctxSource = `Onshape message (${name})`; this.inOnshape = true;
        try { sessionStorage.setItem('fdmfea-ctx', JSON.stringify(c)); } catch {}
        this.announce(); this.start(); return;
      }
    }
    if (name === 'SELECTION') this.onSelection(e.data).catch(err => this.fail(err));
    this.renderDebug();
  }

  async onSelection(data) {
    const sel = parseSelection(data);
    this.lastSelection = sel;
    if (!sel.length || !this.parts) return;
    const partIds = new Set(this.parts.map(p => p.partId));
    // Whole part selected (in the graphics area or the parts list)?
    const body = sel.find(s => partIds.has(s.id) || partIds.has(s.partId));
    // Faces: find which part they belong to.
    const faces = sel.filter(s => s.type === 'FACE' || (!s.type && !partIds.has(s.id)));
    let facePart = null;
    if (faces.length) {
      facePart = faces.find(f => partIds.has(f.partId))?.partId || null;
      if (!facePart) { await this.loadBodyDetails(); facePart = this.partFaces.get(faces[0].id) || null; }
    }
    const target = body ? (partIds.has(body.id) ? body.id : body.partId) : facePart;
    if (faces.length && this.onFaces && (!target || target === this.loadedPart)) {
      if (this.onFaces(faces.map(f => f.id))) return; // consumed by face picking
    }
    if (target && target !== this.loadedPart) {
      $('os-part').value = target;
      await this.loadSelected();
    }
  }

  async loadBodyDetails() {
    const { documentId, wvm, wvmid } = this.ctx;
    const eid = $('os-element').value;
    if (this.bodyDetailsFor === eid) return;
    this.bodyDetailsFor = eid;
    try {
      const r = await apiGet(`/api/v6/partstudios/d/${documentId}/${wvm}/${wvmid}/e/${eid}/bodydetails`);
      this.partFaces.clear();
      for (const b of r.bodies || []) for (const f of b.faces || []) this.partFaces.set(f.id, b.id);
    } catch { /* older relay without this route: part switching by face just won't work */ }
  }

  fail(err) {
    if (err.signin) { this.start(); return; }
    this.onStatus(`<span style="color:var(--bad)">${err.message}</span>`);
  }

  start() {
    const configured = isConfigured(), authed = configured && isSignedIn();
    $('onshape-box').hidden = !(this.inOnshape || this.embedded || configured);
    // The URL box is only for the stand-alone page. Inside Onshape the part comes from the selection.
    $('os-url-box').hidden = !(authed && !this.inOnshape && !this.embedded);
    $('os-auth').hidden = !(configured && !authed && (this.inOnshape || !this.embedded));
    $('os-picker').hidden = !authed || !this.inOnshape;
    $('os-signout').hidden = !authed;
    this.renderDebug();
    if (this.embedded && !this.inOnshape) {
      const got = location.search ? location.search.replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]) : '(nothing)';
      this.onStatus(`<span style="color:var(--warn)">Onshape opened the panel without the document IDs. In the Developer Portal, set the extension's Action URL to exactly:<br><code style="user-select:all;word-break:break-all">https://raman995.github.io/FDM-FEA/?documentId={$documentId}&amp;workspaceOrVersion={$workspaceOrVersion}&amp;workspaceOrVersionId={$workspaceOrVersionId}&amp;elementId={$elementId}</code><br>then reload the Onshape tab. The panel received: <code style="word-break:break-all">${got}</code></span>`);
      return;
    }
    if (this.inOnshape && !configured) {
      this.onStatus('<span style="color:var(--warn)">Running inside Onshape, but this copy of the app has no OAuth client ID / worker URL in config.js. See the README, "Run it inside Onshape".</span>');
      return;
    }
    if (this.inOnshape && !authed) {
      // Sign in automatically. The user already granted access when subscribing to the app,
      // so Onshape's authorize page redirects straight back without asking anything.
      // A short-lived flag prevents a redirect loop if that ever fails; then the button is shown.
      let last = 0; try { last = +sessionStorage.getItem('fdmfea-auto-signin') || 0; } catch {}
      if (Date.now() - last > 2 * 60 * 1000) {
        try { sessionStorage.setItem('fdmfea-auto-signin', String(Date.now())); } catch {}
        this.onStatus('Connecting to Onshape…');
        signInHere();
        return;
      }
      this.onStatus('Automatic connection to Onshape did not complete. Click “Sign in to Onshape” to try again.');
      return;
    }
    if (this.inOnshape && authed) { try { sessionStorage.removeItem('fdmfea-auto-signin'); } catch {} this.listElements(true); }
  }

  renderDebug() {
    const el = $('os-debug'); if (!el) return;
    const m = this.lastMessage;
    let ref = ''; try { ref = document.referrer; } catch {}
    el.textContent = JSON.stringify({ context: this.ctx, contextFrom: this.inOnshape ? this.ctxSource : 'not found', pageUrl: location.href, referrer: ref, server: this.server, embedded: this.embedded,
      lastMessage: m ? JSON.stringify(m).slice(0, 1500) : 'none yet (select something in the graphics area)' }, null, 1);
  }

  async listElements(autoLoad = false) {
    const { documentId, wvm, wvmid, elementId } = this.ctx;
    this.onStatus('Reading Part Studios from Onshape…');
    try {
      const els = await apiGet(`/api/v6/documents/d/${documentId}/${wvm}/${wvmid}/elements?elementType=PARTSTUDIO`);
      const sel = $('os-element'); sel.innerHTML = '';
      for (const e of els) sel.add(new Option(e.name, e.id));
      if (els.some(e => e.id === elementId)) sel.value = elementId;
      $('os-picker').hidden = false;
      $('os-hint').hidden = !this.embedded;
      await this.listParts();
      if (autoLoad && this.parts?.length) {
        // Prefer the part named in the URL, then whatever is selected in Onshape when we start.
        if (this.ctx.partId && this.parts.some(p => p.partId === this.ctx.partId)) $('os-part').value = this.ctx.partId;
        await this.loadSelected();
        if (this.lastMessage?.messageName === 'SELECTION') await this.onSelection(this.lastMessage);
      }
    } catch (err) { this.fail(err); }
  }
  async listParts() {
    const { documentId, wvm, wvmid } = this.ctx;
    const eid = $('os-element').value; if (!eid) return;
    const parts = (await apiGet(`/api/v6/parts/d/${documentId}/${wvm}/${wvmid}/e/${eid}`))
      .filter(p => !p.bodyType || p.bodyType === 'solid')
      .map(p => ({ partId: p.partId, name: p.name, material: p.material?.displayName || p.material?.id || null }));
    this.parts = parts;
    this.bodyDetailsFor = null;
    const sel = $('os-part'); sel.innerHTML = '';
    for (const p of parts) sel.add(new Option(p.name + (p.material ? ` (${p.material})` : ''), p.partId));
    if (parts.length > 1) sel.add(new Option('All parts (merged)', ''));
    this.onStatus(parts.length ? `${parts.length} part(s) found.` : 'No solid parts in this Part Studio.');
  }
  async loadSelected(force = false) {
    const { documentId, wvm, wvmid } = this.ctx;
    const eid = $('os-element').value, pid = $('os-part').value;
    if (!force && pid === this.loadedPart && eid === this.loadedElement) return;
    const part = this.parts?.find(p => p.partId === pid);
    this.onStatus(`Exporting ${part ? `“${part.name}”` : 'the Part Studio'} from Onshape…`);
    try {
      const params = new URLSearchParams({ mode: 'binary', units: 'millimeter', grouping: 'true', scale: '1',
        angleTolerance: '0.0872664626', chordTolerance: '0.02', minFacetWidth: '0.05' });
      const path = pid
        ? `/api/v6/parts/d/${documentId}/${wvm}/${wvmid}/e/${eid}/partid/${encodeURIComponent(pid)}/stl?${params}`
        : `/api/v6/partstudios/d/${documentId}/${wvm}/${wvmid}/e/${eid}/stl?${params}`;
      const buf = await apiGet(path, true);
      this.loadedPart = pid; this.loadedElement = eid;
      await this.onSTL(buf, part?.name || 'Onshape part', part?.material);
      this.loadFaceMap(eid, pid);
    } catch (err) { this.fail(err); }
  }
  // Onshape face IDs for the loaded part, so faces picked in Onshape map onto the analysis mesh and
  // results can be highlighted back in Onshape. Optional: needs the relay's tessellatedfaces route.
  async loadFaceMap(eid, pid) {
    if (!this.onFaceMap) return;
    const { documentId, wvm, wvmid } = this.ctx;
    const params = new URLSearchParams({ chordTolerance: '0.00002', angleTolerance: '0.0872664626',
      outputFaceAppearances: 'false', outputVertexNormals: 'false', outputFacetNormals: 'false', outputTextureCoordinates: 'false', outputIndexTable: 'false', outputErrorFaces: 'false' });
    if (pid) params.set('partId', pid);
    try {
      const bodies = await apiGet(`/api/v6/partstudios/d/${documentId}/${wvm}/${wvmid}/e/${eid}/tessellatedfaces?${params}`);
      if (this.loadedPart !== pid || this.loadedElement !== eid) return;
      const faces = [];
      for (const b of bodies || []) for (const f of b.faces || []) {
        const tris = [];
        for (const fc of f.facets || []) {
          const v = fc.vertices; if (!v || v.length < 3) continue;
          for (let k = 0; k < 3; k++) { const p = Array.isArray(v[k]) ? v[k] : [v[k].x, v[k].y, v[k].z]; tris.push(p[0] * 1000, p[1] * 1000, p[2] * 1000); }
        }
        if (tris.length) faces.push({ id: f.id, partId: b.id, tris: new Float32Array(tris) });
      }
      for (const f of faces) this.partFaces.set(f.id, f.partId);
      this.onFaceMap(faces);
    } catch { this.onFaceMap(null); }
  }
  async loadFromUrl() {
    const m = $('os-url').value.match(/documents\/([0-9a-f]{24})\/([wvm])\/([0-9a-f]{24})\/e\/([0-9a-f]{24})/i);
    if (!m) return this.onStatus('<span style="color:var(--bad)">That does not look like an Onshape Part Studio URL (…/documents/…/w/…/e/…).</span>');
    this.ctx = { documentId: m[1], wvm: m[2].toLowerCase(), wvmid: m[3], elementId: m[4] };
    this.inOnshape = true;
    this.start();
  }
}
