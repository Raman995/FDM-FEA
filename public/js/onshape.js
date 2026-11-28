// Onshape integration (client side). The server holds the credentials; this module
// only talks to our own /api/onshape/* routes.
const $ = id => document.getElementById(id);

export class Onshape {
  constructor({ onStatus, onSTL }) { this.onStatus = onStatus; this.onSTL = onSTL; this.session = null; }

  headers() { return this.session ? { 'X-App-Session': this.session } : {}; }
  async api(path, binary = false) {
    const r = await fetch(path, { headers: this.headers() });
    if (!r.ok) { let msg = r.statusText; try { msg = (await r.json()).error || msg; } catch {} throw new Error(msg); }
    return binary ? r.arrayBuffer() : r.json();
  }

  async init() {
    const q = new URLSearchParams(location.search);
    try { this.session = sessionStorage.getItem('3dstress-session'); } catch {}
    const wvmRaw = (q.get('workspaceOrVersion') || '').toLowerCase();
    this.ctx = {
      documentId: q.get('documentId') || q.get('did'),
      wvm: wvmRaw.startsWith('v') ? 'v' : wvmRaw.startsWith('m') ? 'm' : 'w',
      wvmid: q.get('workspaceOrVersionId') || q.get('workspaceId') || q.get('wid') || q.get('versionId'),
      elementId: q.get('elementId') || q.get('eid'),
    };
    try { this.config = await this.api('/api/config'); } catch { this.config = { mode: 'none' }; }
    window.addEventListener('message', e => {
      if (e.origin !== location.origin || e.data?.type !== '3dstress-auth') return;
      this.session = e.data.session;
      try { sessionStorage.setItem('3dstress-session', this.session); } catch {}
      this.config.authenticated = true;
      this.start();
    });
    $('os-signin').addEventListener('click', () => {
      try { sessionStorage.setItem('3dstress-return', location.search); } catch {}
      const w = window.open('/oauth/login', '3dstress-oauth', 'width=520,height=680');
      if (!w) location.href = '/oauth/login';
    });
    $('os-load').addEventListener('click', () => this.loadSelected());
    $('os-element').addEventListener('change', () => this.listParts());
    $('os-url-load').addEventListener('click', () => this.loadFromUrl());
    this.start();
  }

  async start() {
    const { mode } = this.config;
    if (mode === 'oauth' && !this.config.authenticated) {
      // check whether a stored session is still valid
      try { this.config = await this.api('/api/config'); } catch {}
    }
    const inOnshape = !!(this.ctx.documentId && this.ctx.wvmid);
    const authed = mode === 'apikey' || (mode === 'oauth' && this.config.authenticated);
    $('onshape-box').hidden = !inOnshape;
    $('os-url-box').hidden = !(authed && !inOnshape);
    $('os-signin').hidden = !(mode === 'oauth' && !authed);
    $('os-load').hidden = !authed;
    if (inOnshape && mode === 'none') this.onStatus('<span style="color:var(--warn)">Running inside Onshape, but the server has no Onshape credentials. See README → Onshape setup.</span>');
    if (inOnshape && authed) await this.listElements();
  }

  async listElements() {
    const { documentId, wvm, wvmid, elementId } = this.ctx;
    this.onStatus('Reading Part Studios from Onshape…');
    try {
      const els = await this.api(`/api/onshape/elements?documentId=${documentId}&wvm=${wvm}&wvmid=${wvmid}`);
      const sel = $('os-element'); sel.innerHTML = '';
      for (const e of els) sel.add(new Option(e.name, e.id));
      if (els.some(e => e.id === elementId)) sel.value = elementId;
      await this.listParts();
    } catch (err) { this.onStatus(`<span style="color:var(--bad)">Onshape: ${err.message}</span>`); }
  }
  async listParts() {
    const { documentId, wvm, wvmid } = this.ctx;
    const eid = $('os-element').value; if (!eid) return;
    const parts = await this.api(`/api/onshape/parts?documentId=${documentId}&wvm=${wvm}&wvmid=${wvmid}&elementId=${eid}`);
    this.parts = parts;
    const sel = $('os-part'); sel.innerHTML = '';
    for (const p of parts) sel.add(new Option(p.name + (p.material ? ` (${p.material})` : ''), p.partId));
    if (parts.length > 1) sel.add(new Option('All parts (merged)', ''));
    this.onStatus(`${parts.length} part(s) found. Choose one and click “Load part”.`);
  }
  async loadSelected() {
    const { documentId, wvm, wvmid } = this.ctx;
    const eid = $('os-element').value, pid = $('os-part').value;
    await this.fetchSTL(documentId, wvm, wvmid, eid, pid);
  }
  async fetchSTL(documentId, wvm, wvmid, eid, pid) {
    this.onStatus('Exporting STL from Onshape…');
    try {
      const qs = new URLSearchParams({ documentId, wvm, wvmid, elementId: eid }); if (pid) qs.set('partId', pid);
      const buf = await this.api(`/api/onshape/stl?${qs}`, true);
      const part = this.parts?.find(p => p.partId === pid);
      await this.onSTL(buf, part?.name || 'Onshape part', part?.material);
    } catch (err) { this.onStatus(`<span style="color:var(--bad)">STL export failed: ${err.message}</span>`); }
  }
  async loadFromUrl() {
    const m = $('os-url').value.match(/documents\/([0-9a-f]{24})\/([wvm])\/([0-9a-f]{24})\/e\/([0-9a-f]{24})/i);
    if (!m) return this.onStatus('<span style="color:var(--bad)">That does not look like an Onshape Part Studio URL (…/documents/…/w/…/e/…).</span>');
    this.ctx = { documentId: m[1], wvm: m[2].toLowerCase(), wvmid: m[3], elementId: m[4] };
    $('onshape-box').hidden = false;
    await this.listElements();
  }
}
