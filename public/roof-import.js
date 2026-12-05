/* RoofTrace Pro — import a FirstMate roof report PDF.
   The server reads the numbers; here we switch the report, estimate and Xactimate
   sheet over to them, fill Roof Extras, and show a banner with a way back. */

function importFirstMate() {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = 'application/pdf,.pdf';
  inp.onchange = async () => {
    const file = inp.files && inp.files[0];
    if (!file) return;
    if (file.size > 18 * 1024 * 1024) { alert('That PDF is too large (max 18 MB).'); return; }
    const t = (typeof autoToast === 'function') ? autoToast('⏳ Reading the FirstMate report…', 0) : null;
    try {
      const b64 = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(file); });
      const r = await fetch('/api/roof/import-firstmate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pdfBase64: b64 }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'Could not read that report');
      applyImportedRoof(d);
    } catch (e) {
      alert('⚠️ ' + e.message);
    } finally { if (t) t.remove(); }
  };
  inp.click();
}

function applyImportedRoof(d) {
  window.importedRoof = d;
  // Address into the search box (helps naming the PDFs) if empty
  const a = document.getElementById('addressInput');
  if (a && !a.value.trim()) a.value = d.address || '';
  // Roof Extras from the report
  const set = (id, v) => { const el = document.getElementById(id); if (el && v) el.value = Math.round(v); };
  set('rxe-skylights', d.extras.skylights); set('rxe-chimneys', d.extras.chimneys);
  set('rxe-headwall', d.extras.headwall); set('rxe-sidewall', (d.extras.sidewall || 0) + (d.extras.counter || 0));
  set('rxe-transition', d.extras.transition); set('rxe-step', d.extras.step);
  showImportBanner();
  if (typeof autoToast === 'function') autoToast(`✅ FirstMate report loaded: ${fmt(d.roofSqft, 0)} sq ft (${fmt(d.roofSqft / 100, 2)} SQ), ${d.facets || '—'} facets, ${d.predominantPitch || ''}. Report, Estimate and Xactimate now use these numbers.`, 9000);
  _paintImportedStats();
}

function clearImportedRoof() {
  window.importedRoof = null;
  document.getElementById('importBanner')?.remove();
  if (typeof renderFacets === 'function') renderFacets();   // restores the stats bar from the map tracing
}

function _paintImportedStats() {
  const d = window.importedRoof; if (!d) return;
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  const flat = d.pitchBreakdown.reduce((s, p) => s + p.sqft / (pitchMultipliers[p.pitch] || 1), 0);
  set('statFlatArea', fmt(flat, 0) + ' sq ft'); set('statSlopedArea', fmt(d.roofSqft, 0) + ' sq ft'); set('statSquares', fmt(d.roofSqft / 100, 2));
  set('statRidge', fmt(d.lines.ridge, 0) + ' ft'); set('statHip', fmt(d.lines.hip, 0) + ' ft'); set('statValley', fmt(d.lines.valley, 0) + ' ft');
  set('statEaves', fmt(d.lines.eaves, 0) + ' ft'); set('statRake', fmt(d.lines.rake, 0) + ' ft'); set('statDrip', fmt(d.lines.eaves + d.lines.rake, 0) + ' ft');
}

function showImportBanner() {
  const d = window.importedRoof; if (!d) return;
  document.getElementById('importBanner')?.remove();
  const b = document.createElement('div');
  b.id = 'importBanner';
  b.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:calc(64px + env(safe-area-inset-top, 0px));z-index:1100;background:#fef3c7;color:#78350f;border:1px solid #f59e0b;border-radius:10px;padding:8px 12px;font-size:0.8em;font-weight:700;box-shadow:0 4px 12px rgba(0,0,0,0.35);display:flex;gap:10px;align-items:center;max-width:94vw';
  b.innerHTML = `<span>📥 Using FirstMate: ${fmt(d.roofSqft / 100, 2)} SQ · ${d.predominantPitch || ''} · ${d.facets || '—'} facets</span>
    <button style="background:#78350f;color:#fff;border:none;border-radius:6px;padding:4px 8px;font-weight:700;cursor:pointer">Use my tracing</button>`;
  b.querySelector('button').onclick = clearImportedRoof;
  document.body.appendChild(b);
}

// While a FirstMate report is in use, keep the stats bar showing its numbers
if (typeof refreshStats === 'function') {
  const _origRefresh = refreshStats;
  refreshStats = function () { _origRefresh.apply(this, arguments); if (window.importedRoof) _paintImportedStats(); };
}

window.importFirstMate = importFirstMate;
window.clearImportedRoof = clearImportedRoof;
