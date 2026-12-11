/* RoofTrace Pro — save the roof drawing to the property ("project") and reopen it.
   - Autosaves a few seconds after any change, and again when the page is hidden.
   - The project is the same property the Interior scans use (matched by address).
   - /tool?property=<id> reopens a saved roof exactly as it was left.
   Loaded after tool.html's main script and fence.js (uses their globals). */
(function () {
  const API = '/api/interior/properties';
  const params = new URLSearchParams(location.search);
  let propertyId = params.get('property') || null;
  let propertyAddress = '';
  let restoring = false, saving = false, timer = null, lastSaved = '', lastFailed = false;

  // ── small status pill on the map ──
  const pill = document.createElement('div');
  pill.id = 'roofSaveStatus';
  pill.style.cssText = 'position:absolute;left:10px;bottom:28px;z-index:900;background:rgba(15,23,42,.88);color:#cbd5e1;font:600 12px system-ui,Arial;padding:5px 10px;border-radius:999px;pointer-events:none;display:none';
  (document.getElementById('map') || document.body).appendChild(pill);
  const status = (txt, color) => { pill.textContent = txt; pill.style.color = color || '#cbd5e1'; pill.style.display = txt ? 'block' : 'none'; };
  const clock = () => new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  const val = id => (document.getElementById(id) || {}).value || '';
  const setVal = (id, v) => { const el = document.getElementById(id); if (el && v != null) el.value = v; };
  const currentAddress = () => (val('addressInput') || val('mobileHeaderAddr')).trim();
  const normAddr = a => String(a || '').toLowerCase().replace(/[.,#]/g, ' ').replace(/\s+/g, ' ').trim();
  // Same house number + first street word (+ ZIP when both have one) = same property.
  // "1105 portland dr 76262" matches "1105 Portland Drive, Trophy Club, TX 76262".
  function sameAddress(a, b) {
    a = normAddr(a); b = normAddr(b);
    if (!a || !b) return false;
    if (a === b) return true;
    const key = s => { const m = s.match(/^(\d+[a-z]?)\s+(?:(?:n|s|e|w|north|south|east|west)\s+)?([a-z0-9]+)/); const z = s.match(/\b(\d{5})(?:-\d{4})?\s*$/); return m ? { num: m[1], word: m[2], zip: z ? z[1] : '' } : null; };
    const ka = key(a), kb = key(b);
    if (!ka || !kb) return false;
    return ka.num === kb.num && ka.word === kb.word && (!ka.zip || !kb.zip || ka.zip === kb.zip);
  }

  const lineGroups = () => ({ ridge: ridgeLayer, hip: hipLayer, valley: valleyLayer, eaves: eavesLayer, rake: rakeLayer, drip: dripLayer });
  const pts = layer => { let l = layer.getLatLngs(); if (Array.isArray(l[0])) l = l[0]; return l.map(p => [+p.lat.toFixed(7), +p.lng.toFixed(7)]); };
  const styleOf = o => ({ color: o.color, fillColor: o.fillColor, fillOpacity: o.fillOpacity, weight: o.weight, dashArray: o.dashArray || null });

  function hasContent() {
    const lines = Object.values(lineGroups()).some(g => g.getLayers().length);
    const fence = typeof fenceLayer !== 'undefined' && fenceLayer.getLayers().length;
    return facets.length > 0 || lines || fence;
  }

  function snapshot() {
    const lines = {};
    Object.entries(lineGroups()).forEach(([k, g]) => { lines[k] = g.getLayers().map(l => ({ pts: pts(l), lenFt: l.options.lenFt || null })); });
    let fences = [], gates = [];
    if (typeof fenceLayer !== 'undefined') {
      const runs = fenceLayer.getLayers();
      fences = runs.map(l => ({ pts: pts(l), closed: !!l._fenceClosed }));
      gates = fenceGateLayer.getLayers().map(m => ({ at: [m.getLatLng().lat, m.getLatLng().lng], width: m._gateWidth, run: runs.indexOf(m._gateRun), seg: m._gateSeg }));
    }
    const c = map.getCenter();
    return {
      v: 1,
      address: currentAddress(),
      fields: { claimNumber: val('claimNumber'), inspectorName: val('inspectorName'), companyName: val('companyName'), inspectionDate: val('inspectionDate'), defaultPitch: val('defaultPitch') },
      view: { center: [c.lat, c.lng], zoom: map.getZoom() },
      facetCounter,
      facets: facets.map(f => ({
        label: f.label, pitch: f.pitch, mult: f.mult, flatSqFt: f.flatSqFt, slopedSqFt: f.slopedSqFt, perimFt: f.perimFt || 0,
        auto: !!f.auto, fromLines: !!f.fromLines, pts: pts(f.layer), style: styleOf(f.layer.options),
      })),
      lines, fences, gates,
      fenceCfg: typeof fenceCfg !== 'undefined' ? fenceCfg : null,
      coverage: window.autoCoverage || null,
    };
  }

  function summaryOf(snap) {
    const sloped = snap.facets.reduce((s, f) => s + (f.slopedSqFt || 0), 0);
    const byPitch = {};
    snap.facets.forEach(f => { byPitch[f.pitch] = (byPitch[f.pitch] || 0) + (f.slopedSqFt || 0); });
    const pitch = Object.keys(byPitch).sort((a, b) => byPitch[b] - byPitch[a])[0] || '';
    return { slopedSqFt: sloped, squares: sloped / 100, facets: snap.facets.length, pitch };
  }

  async function api(url, opts) {
    const r = await fetch(url, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...opts });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || ('HTTP ' + r.status));
    return r.json();
  }

  // Find this address's project, or start one.
  async function ensureProperty() {
    if (propertyId) return propertyId;
    const addr = currentAddress();
    if (!addr) return null;
    const list = await api(API);
    const hit = list.find(p => sameAddress(p.address, addr));
    const p = hit || await api(API, { method: 'POST', body: JSON.stringify({ address: addr, claimNumber: val('claimNumber') }) });
    propertyId = p._id; propertyAddress = p.address;
    if (window.rtRememberProject) window.rtRememberProject(propertyId);
    const u = new URL(location.href); u.searchParams.set('property', propertyId); history.replaceState(null, '', u);
    return propertyId;
  }

  async function saveNow() {
    if (restoring || saving || !hasContent()) return;
    const snap = snapshot();
    const json = JSON.stringify(snap);
    if (json === lastSaved) return;
    if (!snap.address && !propertyId) { status('Enter the address to save this roof', '#fbbf24'); return; }
    saving = true; status('Saving…');
    try {
      const id = await ensureProperty();
      if (!id) { status('Enter the address to save this roof', '#fbbf24'); return; }
      await api(`${API}/${id}/roof`, { method: 'PUT', body: JSON.stringify({ roof: snap, summary: summaryOf(snap) }) });
      lastSaved = json; lastFailed = false;
      status('✓ Saved ' + clock(), '#86efac');
    } catch (e) {
      lastFailed = true;
      status('⚠ Not saved yet. Retrying…', '#fca5a5');
      console.warn('roof save failed', e);
    } finally { saving = false; }
  }

  function scheduleSave(ms = 2500) {
    if (restoring) return;
    clearTimeout(timer); timer = setTimeout(saveNow, ms);
  }

  // Last-chance save when the page is hidden or closed (keepalive allows ~64 KB).
  function flushOnLeave() {
    if (restoring || !hasContent() || !propertyId) return;
    const snap = snapshot(); const json = JSON.stringify(snap);
    if (json === lastSaved) return;
    const body = JSON.stringify({ roof: snap, summary: summaryOf(snap) });
    if (body.length < 60000) {
      fetch(`${API}/${propertyId}/roof`, { method: 'PUT', credentials: 'same-origin', keepalive: true, headers: { 'Content-Type': 'application/json' }, body });
      lastSaved = json;
    } else saveNow();
  }

  // ── restore ──
  function clearDrawing() {
    facets.forEach(f => facetLayer.removeLayer(f.layer)); facets.length = 0; facetCounter = 0;
    facetLayer.clearLayers();
    Object.values(lineGroups()).forEach(g => g.clearLayers());
    if (typeof fenceLayer !== 'undefined') { fenceLayer.clearLayers(); fenceGateLayer.clearLayers(); if (window.resetFence) resetFence(); }
    if (typeof coverageLayer !== 'undefined') coverageLayer.clearLayers();
    window.autoCoverage = null;
  }

  function restore(r) {
    restoring = true;
    try {
      clearDrawing();
      setVal('addressInput', r.address); setVal('mobileHeaderAddr', r.address);
      const f = r.fields || {};
      ['claimNumber', 'inspectorName', 'companyName', 'inspectionDate', 'defaultPitch'].forEach(k => { if (f[k]) setVal(k, f[k]); });

      (r.facets || []).forEach(s => {
        const layer = L.polygon(s.pts, { color: '#2563eb', fillColor: '#3b82f6', fillOpacity: 0.22, weight: 2, ...s.style, dashArray: s.style?.dashArray || undefined });
        facetLayer.addLayer(layer);
        const facet = {
          id: Date.now() + '-' + Math.random().toString(16).slice(2),
          label: s.label, pitch: s.pitch, mult: s.mult || pitchMultipliers[s.pitch] || 1,
          layer, flatSqFt: s.flatSqFt, slopedSqFt: s.slopedSqFt, perimFt: s.perimFt || 0,
        };
        if (s.auto) facet.auto = true;
        if (s.fromLines) facet.fromLines = true;
        const short = facet.label.replace(/^Facet\s*/i, '');
        layer.bindTooltip(facet.auto
          ? (facet.slopedSqFt >= 150 ? `<b>${short}</b> · ${facet.pitch}<br>${fmt(facet.slopedSqFt, 0)} sf` : `<b>${short}</b>`)
          : `<b>${facet.label}</b><br>${fmt(facet.slopedSqFt, 0)} sq ft`, { permanent: true, direction: 'center', className: 'facet-label' });
        facets.push(facet);
      });
      facetCounter = Math.max(r.facetCounter || 0, facets.length);

      const groups = lineGroups();
      Object.entries(r.lines || {}).forEach(([k, list]) => {
        const g = groups[k]; const st = modeStyles[k] || {}; if (!g) return;
        list.forEach(l => {
          const opts = { color: st.color, weight: st.weight || 3, opacity: 0.9 };
          if (l.lenFt) opts.lenFt = l.lenFt;
          const line = L.polyline(l.pts, opts);
          g.addLayer(line); attachLineEvents(line, g);
        });
      });

      if (typeof fenceLayer !== 'undefined' && typeof finishRun === 'function') {
        if (r.fenceCfg && typeof fenceCfg !== 'undefined') Object.assign(fenceCfg, r.fenceCfg);
        (r.fences || []).forEach(run => { fenceDraft = run.pts.map(p => L.latLng(p[0], p[1])); finishRun(!!run.closed); });
        const runs = fenceLayer.getLayers();
        (r.gates || []).forEach(gt => {
          const m = L.marker(gt.at, { icon: gateIcon(gt.width), keyboard: false });
          m._gateWidth = gt.width; m._gateRun = runs[gt.run]; m._gateSeg = gt.seg;
          m.on('click', ev => { L.DomEvent.stopPropagation(ev); if (confirm(`Remove this ${m._gateWidth}' gate?`)) { fenceGateLayer.removeLayer(m); refreshFence(); } });
          fenceGateLayer.addLayer(m);
        });
        if (typeof refreshFence === 'function') refreshFence();
      }

      if (r.coverage) {
        window.autoCoverage = r.coverage;
        if (r.coverage.ratio < 0.9 && r.coverage.footprint && typeof coverageLayer !== 'undefined') {
          L.polygon(r.coverage.footprint.map(p => [p.lat, p.lon]), { color: '#ef4444', weight: 3, dashArray: '8,6', fill: false, interactive: false }).addTo(coverageLayer);
        }
      }

      renderFacets();
      if (r.view && r.view.center) map.setView(r.view.center, r.view.zoom || 20);
    } finally {
      restoring = false;
    }
    lastSaved = JSON.stringify(snapshot());
  }

  async function openFromUrl() {
    if (!propertyId) return;
    try {
      const p = await api(`${API}/${propertyId}`);
      propertyAddress = p.address;
      if (p.roof) {
        restore(p.roof);
        const t = p.roofSummary?.savedAt ? new Date(p.roofSummary.savedAt) : null;
        status('Opened saved roof' + (t ? ` · saved ${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}-${t.getFullYear()}` : ''), '#93c5fd');
      } else {
        setVal('addressInput', p.address); setVal('mobileHeaderAddr', p.address);
        if (p.claimNumber) setVal('claimNumber', p.claimNumber);
        status('New roof for this project. Tap Go to find it.', '#93c5fd');
      }
    } catch (e) {
      console.warn('could not open project', e);
      status('Could not open that project', '#fca5a5');
      propertyId = null;
    }
  }

  // ── hooks into the tool ──
  // Every facet/line change ends in refreshStats(); fences end in refreshFence().
  const _refresh = window.refreshStats;
  refreshStats = window.refreshStats = function () { const r = _refresh.apply(this, arguments); scheduleSave(); return r; };
  if (typeof refreshFence === 'function') {
    const _rf = refreshFence;
    refreshFence = window.refreshFence = function () { const r = _rf.apply(this, arguments); scheduleSave(); return r; };
  }
  ['claimNumber', 'inspectorName', 'companyName', 'inspectionDate'].forEach(id => {
    const el = document.getElementById(id); if (el) el.addEventListener('change', () => scheduleSave(800));
  });
  // Catch edits that don't go through refreshStats (dragging facet corners, etc.).
  setInterval(() => { if (!restoring && hasContent()) saveNow(); }, 10000);

  // A different address means a different job: save this one, then start clean.
  const _geocode = window.geocodeAddress || geocodeAddress;
  geocodeAddress = window.geocodeAddress = async function () {
    const prev = propertyAddress || (lastSaved ? JSON.parse(lastSaved).address : '');
    if (prev && !sameAddress(currentAddress(), prev)) {
      if (propertyId) { clearTimeout(timer); await saveNow(); }
      clearDrawing(); renderFacets();
      propertyId = null; propertyAddress = ''; lastSaved = '';
      const u = new URL(location.href); u.searchParams.delete('property'); history.replaceState(null, '', u);
      status('');
    }
    return _geocode.apply(this, arguments);
  };

  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushOnLeave(); });
  window.addEventListener('pagehide', flushOnLeave);

  // Leaving via our own buttons: save first.
  window.roofSaveNow = async () => { clearTimeout(timer); await saveNow(); };
  window.openProjects = async () => { await window.roofSaveNow(); location.href = '/projects'; };
  const _openInterior = window.openInterior;
  window.openInterior = async function () {
    await window.roofSaveNow();
    if (propertyId) { location.href = '/interior#/p/' + propertyId; return; }
    return _openInterior && _openInterior.apply(this, arguments);
  };

  if (document.readyState === 'complete') openFromUrl(); else window.addEventListener('load', () => setTimeout(openFromUrl, 300));
})();
