// Web Worker wrapper so the UI stays responsive while solving.
import { runAnalysis } from './analyze.js';

self.onmessage = (e) => {
  const { id, kind, job } = e.data;
  const progress = p => self.postMessage({ id, type: 'progress', ...p });
  try {
    if (kind === 'analyze') {
      const res = runAnalysis(job, progress);
      const transfer = [res.pos.buffer, res.disp.buffer, res.mesh.faces.buffer, res.mesh.nodeId.buffer, res.mesh.solid.buffer,
        ...Object.values(res.fields).map(f => f.buffer)];
      self.postMessage({ id, type: 'result', result: res }, transfer);
    } else if (kind === 'orientation') {
      const dirs = job.candidates;
      const rows = [];
      dirs.forEach((c, i) => {
        progress({ stage: `Orientation study ${i + 1}/${dirs.length}: build axis ${c.label}`, pct: 100 * i / dirs.length });
        try {
          const r = runAnalysis({ ...job, buildDir: c.dir }, p => progress({ stage: `Orientation ${c.label}: ${p.stage}`, pct: 100 * (i + (p.pct || 0) / 100) / dirs.length }));
          const s = r.summary;
          rows.push({ label: c.label, dir: c.dir, SF: s.SF?.value, mode: s.SF?.mode, SFaway: s.SFawayFromFixtures?.value, modeAway: s.SFawayFromFixtures?.mode,
            vonMises: s.vonMises?.value, interlayerTension: s.interlayerTension?.value, displacement: s.displacement?.value, SFiso: s.SFiso?.value });
        } catch (err) { rows.push({ label: c.label, dir: c.dir, error: err.message }); }
      });
      self.postMessage({ id, type: 'result', result: { rows } });
    }
  } catch (err) {
    self.postMessage({ id, type: 'error', message: err.message || String(err) });
  }
};
