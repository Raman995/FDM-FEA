// Onshape integration: runs entirely in the browser. Reads the document context from the
// extension URL, signs in with OAuth (via auth.js) and exports parts as STL.
import { isConfigured, isSignedIn, signInHere, signInPopup, signOut, apiGet } from './auth.js';

const $ = id => document.getElementById(id);
const ID = /^[0-9a-f]{24}$/i;

export class Onshape {
  constructor({ onStatus, onSTL }) { this.onStatus = onStatus; this.onSTL = onSTL; }

  init() {
    const q = new URLSearchParams(location.search);
    const wvmRaw = (q.get('workspaceOrVersion') || '').toLowerCase();
    const wvmid = q.get('workspaceOrVersionId') || q.get('workspaceId') || q.get('versionId');
    this.ctx = {
      documentId: q.get('documentId'),
      wvm: wvmRaw.startsWith('v') || (!q.get('workspaceId') && q.get('versionId')) ? 'v' : wvmRaw.startsWith('m') ? 'm' : 'w',
      wvmid,
      elementId: q.get('elementId'),
    };
    this.server = q.get('server') || '';
    this.inOnshape = ID.test(this.ctx.documentId || '') && ID.test(wvmid || '');
    this.announce();
    $('os-signin').addEventListener('click', () => signInHere());
    $('os-signin-popup').addEventListener('click', async () => {
      try { await signInPopup(); this.start(); } catch (err) { this.onStatus(`<span style="color:var(--bad)">${err.message}</span>`); }
    });
    $('os-signout').addEventListener('click', () => { signOut(); this.start(); });
    $('os-load').addEventListener('click', () => this.loadSelected());
    $('os-part').addEventListener('change', () => this.loadSelected());
    $('os-element').addEventListener('change', () => this.listParts().then(() => this.loadSelected()).catch(err => this.fail(err)));
    $('os-url-load').addEventListener('click', () => this.loadFromUrl());
    this.start();
  }

  // Onshape only talks to an extension after it announces itself (applicationInit), and
  // expects periodic keepAlive messages while the user works in the panel.
  announce() {
    if (window.parent === window || !/^https:\/\/[a-z0-9.-]+\.onshape\.com$/i.test(this.server)) return;
    const base = { documentId: this.ctx.documentId, workspaceId: this.ctx.wvmid, elementId: this.ctx.elementId };
    const post = messageName => { try { window.parent.postMessage({ ...base, messageName }, this.server); } catch {} };
    post('applicationInit');
    setInterval(() => post('keepAlive'), 4 * 60 * 1000);
  }

  fail(err) {
    if (err.signin) { this.start(); return; }
    this.onStatus(`<span style="color:var(--bad)">${err.message}</span>`);
  }

  start() {
    const configured = isConfigured(), authed = configured && isSignedIn();
    $('onshape-box').hidden = !(this.inOnshape || configured);
    $('os-url-box').hidden = !(authed && !this.inOnshape);
    $('os-auth').hidden = !(configured && !authed);
    $('os-picker').hidden = !authed || !this.inOnshape;
    $('os-signout').hidden = !authed;
    if (this.inOnshape && !configured) {
      $('onshape-box').hidden = false;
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

  async listElements(autoLoad = false) {
    const { documentId, wvm, wvmid, elementId } = this.ctx;
    this.onStatus('Reading Part Studios from Onshape…');
    try {
      const els = await apiGet(`/api/v6/documents/d/${documentId}/${wvm}/${wvmid}/elements?elementType=PARTSTUDIO`);
      const sel = $('os-element'); sel.innerHTML = '';
      for (const e of els) sel.add(new Option(e.name, e.id));
      if (els.some(e => e.id === elementId)) sel.value = elementId;
      $('os-picker').hidden = false;
      await this.listParts();
      if (autoLoad && this.parts?.length) await this.loadSelected();
    } catch (err) { this.fail(err); }
  }
  async listParts() {
    const { documentId, wvm, wvmid } = this.ctx;
    const eid = $('os-element').value; if (!eid) return;
    const parts = (await apiGet(`/api/v6/parts/d/${documentId}/${wvm}/${wvmid}/e/${eid}`))
      .filter(p => !p.bodyType || p.bodyType === 'solid')
      .map(p => ({ partId: p.partId, name: p.name, material: p.material?.displayName || p.material?.id || null }));
    this.parts = parts;
    const sel = $('os-part'); sel.innerHTML = '';
    for (const p of parts) sel.add(new Option(p.name + (p.material ? ` (${p.material})` : ''), p.partId));
    if (parts.length > 1) sel.add(new Option('All parts (merged)', ''));
    this.onStatus(parts.length ? `${parts.length} part(s) found.` : 'No solid parts in this Part Studio.');
  }
  async loadSelected() {
    const { documentId, wvm, wvmid } = this.ctx;
    const eid = $('os-element').value, pid = $('os-part').value;
    this.onStatus('Exporting STL from Onshape…');
    try {
      const params = new URLSearchParams({ mode: 'binary', units: 'millimeter', grouping: 'true', scale: '1',
        angleTolerance: '0.0872664626', chordTolerance: '0.02', minFacetWidth: '0.05' });
      const path = pid
        ? `/api/v6/parts/d/${documentId}/${wvm}/${wvmid}/e/${eid}/partid/${encodeURIComponent(pid)}/stl?${params}`
        : `/api/v6/partstudios/d/${documentId}/${wvm}/${wvmid}/e/${eid}/stl?${params}`;
      const buf = await apiGet(path, true);
      const part = this.parts?.find(p => p.partId === pid);
      await this.onSTL(buf, part?.name || 'Onshape part', part?.material);
    } catch (err) { this.fail(err); }
  }
  async loadFromUrl() {
    const m = $('os-url').value.match(/documents\/([0-9a-f]{24})\/([wvm])\/([0-9a-f]{24})\/e\/([0-9a-f]{24})/i);
    if (!m) return this.onStatus('<span style="color:var(--bad)">That does not look like an Onshape Part Studio URL (…/documents/…/w/…/e/…).</span>');
    this.ctx = { documentId: m[1], wvm: m[2].toLowerCase(), wvmid: m[3], elementId: m[4] };
    this.inOnshape = true;
    this.start();
  }
}
