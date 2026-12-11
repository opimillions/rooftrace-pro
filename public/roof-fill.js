/* RoofTrace Pro — "Fill hidden roof" (assume what trees hide).
   After auto-measure, the coverage check stores the building footprint (OpenStreetMap).
   Here we push that footprint out by a normal eave overhang, subtract the roof Google
   actually measured, and turn what's left into ASSUMED facets at the predominant pitch.
   The footprint edges inside the hidden area become assumed eave (drip edge) lines —
   the visible eave lines continued until they meet.
   Assumed pieces are drawn dashed amber and flagged in the report.
   Loaded after tool.html's main script; uses polygonClipping (public/lib). */

const FILL_OVERHANG_FT = 1.5;

function _fillProj(pts) {
  const lat0 = pts.reduce((s, p) => s + p.lat, 0) / pts.length;
  const lng0 = pts.reduce((s, p) => s + p.lng, 0) / pts.length;
  const kx = 111320 * Math.cos(lat0 * Math.PI / 180) * 3.28084, ky = 111320 * 3.28084;
  return {
    xy: ll => [(ll.lng - lng0) * kx, (ll.lat - lat0) * ky],   // ft, x east, y north
    ll: p => [lat0 + p[1] / ky, lng0 + p[0] / kx],
  };
}

const _signedArea = r => { let a = 0; for (let i = 0; i < r.length; i++) { const p = r[i], q = r[(i + 1) % r.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; };

// Offset a simple polygon outward by d (ft): shift each edge along its outward normal, re-intersect neighbours
function _offsetRing(ring, d) {
  const n = ring.length, ccw = _signedArea(ring) > 0, out = [];
  const nrm = (a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1; return ccw ? [dy / L, -dx / L] : [-dy / L, dx / L]; };
  for (let i = 0; i < n; i++) {
    const p0 = ring[(i - 1 + n) % n], p1 = ring[i], p2 = ring[(i + 1) % n];
    const n1 = nrm(p0, p1), n2 = nrm(p1, p2);
    const a1 = [p0[0] + n1[0] * d, p0[1] + n1[1] * d], b1 = [p1[0] + n1[0] * d, p1[1] + n1[1] * d];
    const a2 = [p1[0] + n2[0] * d, p1[1] + n2[1] * d], b2 = [p2[0] + n2[0] * d, p2[1] + n2[1] * d];
    const d1 = [b1[0] - a1[0], b1[1] - a1[1]], d2 = [b2[0] - a2[0], b2[1] - a2[1]];
    const den = d1[0] * d2[1] - d1[1] * d2[0];
    if (Math.abs(den) < 1e-6) { out.push(b1); continue; }               // straight through
    const t = ((a2[0] - a1[0]) * d2[1] - (a2[1] - a1[1]) * d2[0]) / den;
    const x = [a1[0] + d1[0] * t, a1[1] + d1[1] * t];
    // avoid spikes on very sharp corners
    out.push(Math.hypot(x[0] - p1[0], x[1] - p1[1]) > d * 4 ? b1 : x);
  }
  return out;
}

const _distToSeg = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1e-9;
  let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2; t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
};
const _distToRing = (p, r) => Math.min(...r.map((a, i) => _distToSeg(p, a, r[(i + 1) % r.length])));

function fillHiddenRoof() {
  const cov = window.autoCoverage;
  if (!cov || !cov.footprint) { alert('Run ⚡ Auto-Measure first — the hidden area is worked out from the building outline.'); return; }
  if (typeof polygonClipping === 'undefined') { alert('Polygon tools did not load. Refresh the page and try again.'); return; }
  if (facets.some(f => f.assumed) && !confirm('Replace the assumed (dashed) roof already added?')) return;
  clearAssumedRoof();

  const measured = facets.filter(f => !f.assumed);
  const proj = _fillProj(cov.footprint.map(p => ({ lat: p.lat, lng: p.lon })));
  let foot = cov.footprint.map(p => proj.xy({ lat: p.lat, lng: p.lon }));
  if (foot.length > 2 && Math.hypot(foot[0][0] - foot[foot.length - 1][0], foot[0][1] - foot[foot.length - 1][1]) < 0.01) foot.pop();
  const outline = _offsetRing(foot, FILL_OVERHANG_FT);

  const close = r => r.concat([r[0]]);
  const measuredPolys = measured.map(f => [close((f.layer.getLatLngs()[0] || []).map(ll => proj.xy(ll)))]).filter(p => p[0].length >= 4);
  let pieces;
  try { pieces = polygonClipping.difference([close(outline)], ...measuredPolys); }
  catch (e) { console.error(e); alert('Could not work out the hidden area for this building.'); return; }

  // Pitch for the hidden area: the most common measured pitch (by area)
  const byPitch = {};
  measured.forEach(f => { byPitch[f.pitch] = (byPitch[f.pitch] || 0) + f.slopedSqFt; });
  const pitch = Object.keys(byPitch).sort((a, b) => byPitch[b] - byPitch[a])[0] || document.getElementById('defaultPitch')?.value || '6/12';

  let added = 0, addedSF = 0, eaveFt = 0;
  pieces.forEach(poly => {
    const ring = poly[0].slice(0, -1);
    const holes = poly.slice(1).reduce((s, h) => s + Math.abs(_signedArea(h.slice(0, -1))), 0);
    const area = Math.abs(_signedArea(ring)) - holes;
    let perim = 0; ring.forEach((p, i) => { const q = ring[(i + 1) % ring.length]; perim += Math.hypot(q[0] - p[0], q[1] - p[1]); });
    if (area < 40 || area / perim < 1.5) return;            // slivers along measured edges

    const shape = L.polygon(ring.map(proj.ll), { color: '#f59e0b', weight: 2, dashArray: '6,5', fillColor: '#f59e0b', fillOpacity: 0.18 });
    facetLayer.addLayer(shape);
    const mult = pitchMultipliers[pitch] || 1.118;
    const f = {
      id: Date.now() + '-' + Math.random().toString(16).slice(2),
      label: getNextLabel(), pitch, layer: shape, assumed: true, auto: true,
      flatSqFt: area, mult, slopedSqFt: area * mult, perimFt: perim,
    };
    const short = f.label.replace(/^Facet\s*/i, '');
    shape.bindTooltip(`<b>${short}</b> · assumed · ${pitch}<br>${fmt(f.slopedSqFt, 0)} sf`, { permanent: true, direction: 'center', className: 'facet-label' });
    facets.push(f);
    added++; addedSF += f.slopedSqFt;

    // Hidden eaves: edges of this piece that run along the building outline
    ring.forEach((a, i) => {
      const b = ring[(i + 1) % ring.length];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 3) return;
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      if (_distToRing(mid, outline) > 0.8) return;
      const line = L.polyline([proj.ll(a), proj.ll(b)], { color: modeStyles.eaves.color, weight: modeStyles.eaves.weight, opacity: 0.9, dashArray: '8,6', lenFt: len, assumed: true });
      eavesLayer.addLayer(line);
      attachLineEvents(line, eavesLayer);
      undoStack.push({ layer: line, group: eavesLayer });
      eaveFt += len;
    });
  });

  renderFacets();
  window.assumedRoof = added ? { sqft: addedSF, eaveFt, pitch } : null;
  autoToast(added
    ? `🌳 Added ${fmt(addedSF, 0)} sq ft of assumed roof at ${pitch} and ${fmt(eaveFt, 0)} ft of assumed eave (dashed). Draw any hips, ridges or valleys you can see under the trees.`
    : 'Nothing large enough to fill — the measured roof already covers the building outline.', 10000);
}

function clearAssumedRoof() {
  for (let i = facets.length - 1; i >= 0; i--) if (facets[i].assumed) { facetLayer.removeLayer(facets[i].layer); facets.splice(i, 1); }
  eavesLayer.getLayers().filter(l => l.options.assumed).forEach(l => eavesLayer.removeLayer(l));
  window.assumedRoof = null;
  renderFacets();
}

// Offer the fill right on the map when the coverage check finds a gap
function offerFillHiddenRoof(pct) {
  document.getElementById('fillOffer')?.remove();
  const b = document.createElement('button');
  b.id = 'fillOffer';
  b.innerHTML = `🌳 Fill hidden roof (${pct}% measured)`;
  b.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(90px + 40px + 52px + env(safe-area-inset-bottom, 0px) + 64px);z-index:1200;background:#f59e0b;color:#111;border:none;border-radius:22px;padding:11px 18px;font-weight:800;font-size:0.9em;box-shadow:0 4px 14px rgba(0,0,0,0.45);cursor:pointer';
  if (window.innerWidth > 700) b.style.bottom = '90px';
  b.onclick = () => { b.remove(); fillHiddenRoof(); };
  document.body.appendChild(b);
}

window.fillHiddenRoof = fillHiddenRoof;
window.clearAssumedRoof = clearAssumedRoof;
window.offerFillHiddenRoof = offerFillHiddenRoof;
