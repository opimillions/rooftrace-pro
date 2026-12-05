/* RoofTrace Pro — Roof → Xactimate.
   1. Underlay: a to-scale, top-down PNG of the traced roof (facets, labeled lines,
      10 ft scale bar, north arrow) for Xactimate → Sketch → Options → Import →
      Import Underlay Image, then Set Scale on the scale bar and trace the roof.
   2. Measurement sheet: the roof numbers in the order they're entered in Xactimate,
      plus a facet-by-facet table. Download as PDF or copy as text.
   Loaded by tool.html after its main script (uses facets, the line layers,
   lineLengthFt, fmt, pitchMultipliers). */

const RX_PX_PER_FT = 12;      // drawing scale before fitting
const RX_MAX_PX = 4200;
const RX_LINE_TYPES = [
  { key: 'ridge',  label: 'Ridge',  color: '#dc2626', layer: () => ridgeLayer },
  { key: 'hip',    label: 'Hip',    color: '#ea580c', layer: () => hipLayer },
  { key: 'valley', label: 'Valley', color: '#16a34a', layer: () => valleyLayer },
  { key: 'eaves',  label: 'Eave',   color: '#b45309', layer: () => eavesLayer },
  { key: 'rake',   label: 'Rake',   color: '#7c3aed', layer: () => rakeLayer },
  { key: 'drip',   label: 'Drip edge', color: '#0891b2', layer: () => dripLayer },
];
const rxEsc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const rxPad = n => String(n).padStart(2, '0');
const rxToday = () => { const d = new Date(); return `${rxPad(d.getMonth() + 1)}-${rxPad(d.getDate())}-${d.getFullYear()}`; };
const rxDate = v => { if (!v) return rxToday(); const [y, m, d] = String(v).split('-'); return d ? `${m}-${d}-${y}` : v; };
const rxFtIn = ft => { let f = Math.floor(ft + 1e-9), i = Math.round((ft - f) * 12); if (i === 12) { f++; i = 0; } return `${f}' ${i}"`; };

function rxAddress() {
  const a = document.getElementById('addressInput')?.value || document.getElementById('mobileHeaderAddr')?.value || '';
  return a.trim() || 'Roof';
}

// ── Roof extras entered by hand (sidebar "Roof Extras") ─────────────────────
const RX_EXTRAS = [
  { key: 'skylights',  id: 'rxe-skylights',  label: 'Skylights',          unit: 'ea' },
  { key: 'chimneys',   id: 'rxe-chimneys',   label: 'Chimneys',           unit: 'ea' },
  { key: 'pipejacks',  id: 'rxe-pipejacks',  label: 'Pipe jacks',         unit: 'ea' },
  { key: 'vents',      id: 'rxe-vents',      label: 'Roof vents',         unit: 'ea' },
  { key: 'step',       id: 'rxe-step',       label: 'Step flashing',      unit: 'LF' },
  { key: 'headwall',   id: 'rxe-headwall',   label: 'Headwall flashing',  unit: 'LF' },
  { key: 'sidewall',   id: 'rxe-sidewall',   label: 'Sidewall flashing',  unit: 'LF' },
  { key: 'transition', id: 'rxe-transition', label: 'Transition',         unit: 'LF' },
];
function rxExtras() {
  const out = {};
  RX_EXTRAS.forEach(x => { const v = parseFloat(document.getElementById(x.id)?.value); out[x.key] = Number.isFinite(v) && v > 0 ? v : 0; });
  return out;
}
// [label, "12 ea"] rows for the extras that were filled in
function rxExtraRows(e = rxExtras()) {
  return RX_EXTRAS.filter(x => e[x.key] > 0).map(x => [x.label, x.unit === 'LF' ? `${fmt(e[x.key], 0)} LF` : `${fmt(e[x.key], 0)} ea`]);
}

// ── Numbers ──────────────────────────────────────────────────────────────────
// Measurements imported from a FirstMate report (no drawing, numbers only)
function rxImportedMeasurements(r) {
  const rows = r.pitchBreakdown.map(p => ({ pitch: p.pitch, sloped: p.sqft, flat: p.sqft / (pitchMultipliers[p.pitch] || 1) }));
  const byPitch = {}; rows.forEach(x => { byPitch[x.pitch] = (byPitch[x.pitch] || 0) + x.sloped; });
  const sloped = r.roofSqft, flat = rows.reduce((s, x) => s + x.flat, 0);
  const L = r.lines;
  return {
    sloped, flat, squares: sloped / 100, byPitch, predominant: r.predominantPitch || Object.keys(byPitch)[0] || '—',
    ridge: L.ridge, hip: L.hip, valley: L.valley, eaves: L.eaves, rake: L.rake,
    drip: L.eaves + L.rake, perimeter: L.eaves + L.rake,
    facets: rows.map(x => ({ label: `${x.pitch} sections`, pitch: x.pitch, flat: x.flat, sloped: x.sloped })),
    imported: r,
  };
}

function rxMeasurements() {
  if (window.importedRoof) return rxImportedMeasurements(window.importedRoof);
  const L = {};
  RX_LINE_TYPES.forEach(t => { L[t.key] = t.layer().getLayers().reduce((s, l) => s + lineLengthFt(l), 0); });
  const sloped = facets.reduce((s, f) => s + f.slopedSqFt, 0);
  const flat = facets.reduce((s, f) => s + f.flatSqFt, 0);
  const byPitch = {};
  facets.forEach(f => { byPitch[f.pitch] = (byPitch[f.pitch] || 0) + f.slopedSqFt; });
  const predominant = Object.keys(byPitch).sort((a, b) => byPitch[b] - byPitch[a])[0] || '—';
  const drip = L.drip > 0 ? L.drip : L.eaves + L.rake;
  return {
    sloped, flat, squares: sloped / 100, predominant, byPitch,
    ridge: L.ridge, hip: L.hip, valley: L.valley, eaves: L.eaves, rake: L.rake, drip,
    perimeter: L.eaves + L.rake,
    facets: facets.map(f => ({ label: f.label, pitch: f.pitch, flat: f.flatSqFt, sloped: f.slopedSqFt })),
  };
}

function rxRows(m) {
  const ft = v => v ? `${fmt(v, 0)} LF` : '—';
  return [
    ['Roof surface area', `${fmt(m.sloped, 0)} SF`],
    ['Number of squares', fmt(m.squares, 2)],
    ['  with 10% waste', fmt(m.squares * 1.10, 2)],
    ['  with 15% waste', fmt(m.squares * 1.15, 2)],
    ['Flat (plan) area', `${fmt(m.flat, 0)} SF`],
    ['Predominant pitch', m.predominant],
    ['Ridges', ft(m.ridge)],
    ['Hips', ft(m.hip)],
    ['Ridges + hips (ridge cap)', ft(m.ridge + m.hip)],
    ['Valleys', ft(m.valley)],
    ['Eaves', ft(m.eaves)],
    ['Rakes', ft(m.rake)],
    ['Perimeter (eaves + rakes)', ft(m.perimeter)],
    ['Drip edge', ft(m.drip)],
    ['Starter (eaves)', ft(m.eaves)],
    ...rxExtraRows(),
  ];
}

// ── Underlay drawing ─────────────────────────────────────────────────────────
function rxGeometry() {
  const pts = [];
  facets.forEach(f => (f.layer.getLatLngs()[0] || []).forEach(ll => pts.push(ll)));
  RX_LINE_TYPES.forEach(t => t.layer().getLayers().forEach(l => l.getLatLngs().forEach(ll => pts.push(ll))));
  if (!pts.length) return null;
  const lat0 = pts.reduce((s, p) => s + p.lat, 0) / pts.length;
  const lng0 = pts.reduce((s, p) => s + p.lng, 0) / pts.length;
  const kx = 111320 * Math.cos(lat0 * Math.PI / 180) * 3.28084, ky = 111320 * 3.28084;
  const toFt = ll => [(ll.lng - lng0) * kx, -(ll.lat - lat0) * ky];   // x east, y down (north up)
  const polys = facets.map(f => ({ f, pts: (f.layer.getLatLngs()[0] || []).map(toFt) })).filter(p => p.pts.length >= 3);
  const lines = [];
  RX_LINE_TYPES.forEach(t => t.layer().getLayers().forEach(l => lines.push({ t, pts: l.getLatLngs().map(toFt), ft: lineLengthFt(l) })));
  const all = polys.flatMap(p => p.pts).concat(lines.flatMap(l => l.pts));
  const minX = Math.min(...all.map(p => p[0])), minY = Math.min(...all.map(p => p[1]));
  const sh = p => [p[0] - minX, p[1] - minY];
  polys.forEach(p => { p.pts = p.pts.map(sh); });
  lines.forEach(l => { l.pts = l.pts.map(sh); });
  return { polys, lines, w: Math.max(...all.map(p => p[0])) - minX, h: Math.max(...all.map(p => p[1])) - minY };
}

function rxCentroid(pts) {
  let A = 0, cx = 0, cy = 0;
  pts.forEach((a, i) => { const b = pts[(i + 1) % pts.length], k = a[0] * b[1] - b[0] * a[1]; A += k; cx += (a[0] + b[0]) * k; cy += (a[1] + b[1]) * k; });
  if (Math.abs(A) < 1e-6) return pts[0];
  return [cx / (3 * A), cy / (3 * A)];
}

function rxSVG(title, subtitle) {
  const g = rxGeometry();
  if (!g) return null;
  const margin = 10, head = 9, foot = 12;                           // ft
  const ftW = Math.max(g.w + margin * 2, 70), ftH = g.h + margin * 2 + head + foot;
  const s = Math.min(RX_PX_PER_FT, RX_MAX_PX / Math.max(ftW, ftH));
  const W = Math.round(ftW * s), H = Math.round(ftH * s);
  const fs = Math.max(12, Math.min(20, s * 1.25));
  const offX = (ftW - g.w) / 2;
  const P = p => [((offX + p[0]) * s).toFixed(1), ((margin + head + p[1]) * s).toFixed(1)];

  let body = '';
  g.polys.forEach(p => {
    body += `<polygon points="${p.pts.map(P).map(q => q.join(',')).join(' ')}" fill="#f1f5f9" stroke="#000" stroke-width="2.5" stroke-linejoin="round"/>`;
  });
  g.lines.forEach(l => {
    const pts = l.pts.map(P);
    body += `<polyline points="${pts.map(q => q.join(',')).join(' ')}" fill="none" stroke="${l.t.color}" stroke-width="4" stroke-linecap="round"/>`;
  });
  // line length labels (true length), offset off the line, kept upright
  g.lines.forEach(l => {
    if (l.ft < 3) return;
    const a = l.pts[0], b = l.pts[l.pts.length - 1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const dx = (b[0] - a[0]) / len, dy = (b[1] - a[1]) / len;
    const m = P([(a[0] + b[0]) / 2 - dy * 1.6, (a[1] + b[1]) / 2 + dx * 1.6]);
    let ang = Math.atan2(dy, dx) * 180 / Math.PI;
    if (ang > 90) ang -= 180; if (ang < -90) ang += 180;
    body += `<text x="${m[0]}" y="${m[1]}" transform="rotate(${ang.toFixed(1)} ${m[0]} ${m[1]})" text-anchor="middle" dominant-baseline="middle" font-size="${fs * 0.85}" font-weight="700" fill="${l.t.color}" font-family="Arial" paint-order="stroke" stroke="#fff" stroke-width="4">${rxFtIn(l.ft)}</text>`;
  });
  // facet labels
  g.polys.forEach(p => {
    const c = P(rxCentroid(p.pts));
    const short = p.f.label.replace(/^Facet\s*/i, '');
    body += `<text x="${c[0]}" y="${c[1]}" text-anchor="middle" font-size="${fs * 1.15}" font-weight="800" fill="#0f172a" font-family="Arial" paint-order="stroke" stroke="#fff" stroke-width="4">${rxEsc(short)}</text>
      <text x="${c[0]}" y="${(+c[1] + fs * 1.15).toFixed(1)}" text-anchor="middle" font-size="${fs * 0.8}" fill="#334155" font-family="Arial" paint-order="stroke" stroke="#fff" stroke-width="3">${rxEsc(p.f.pitch)} · ${fmt(p.f.slopedSqFt, 0)} SF</text>`;
  });

  // North arrow (top-right)
  const nx = W - margin * s * 0.6, ny = head * s * 0.55, na = Math.max(18, fs * 1.4);
  const north = `<g><path d="M ${nx} ${ny - na} L ${nx - na * 0.45} ${ny + na * 0.55} L ${nx} ${ny + na * 0.2} L ${nx + na * 0.45} ${ny + na * 0.55} Z" fill="#000"/>
    <text x="${nx}" y="${ny + na * 1.25}" text-anchor="middle" font-size="${fs}" font-weight="800" font-family="Arial">N</text></g>`;

  // 10 ft scale bar
  const bx = margin * s * 0.6, by = (ftH - foot * 0.62) * s, bl = 10 * s, t = Math.max(10, s * 0.9);
  const bar = `<g stroke="#000" stroke-width="3"><line x1="${bx}" y1="${by}" x2="${bx + bl}" y2="${by}"/>
      <line x1="${bx}" y1="${by - t}" x2="${bx}" y2="${by + t}"/><line x1="${bx + bl}" y1="${by - t}" x2="${bx + bl}" y2="${by + t}"/>
      ${[1,2,3,4,5,6,7,8,9].map(i => `<line x1="${bx + i * s}" y1="${by - t / 2}" x2="${bx + i * s}" y2="${by}" stroke-width="1.5"/>`).join('')}</g>
    <text x="${bx + bl + 14}" y="${by}" dominant-baseline="middle" font-size="${fs}" font-weight="700" font-family="Arial">10 ft scale — set scale on the end ticks</text>`;

  // Legend
  const used = RX_LINE_TYPES.filter(t => g.lines.some(l => l.t.key === t.key));
  let lx = bx, ly = by + t + fs * 1.6;
  const legend = used.map(t => {
    const x = lx; lx += fs * 6.2;
    return `<line x1="${x}" y1="${ly}" x2="${x + fs * 1.6}" y2="${ly}" stroke="${t.color}" stroke-width="4" stroke-linecap="round"/>
      <text x="${x + fs * 2}" y="${ly}" dominant-baseline="middle" font-size="${fs * 0.85}" font-family="Arial" fill="#000">${t.label}</text>`;
  }).join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    <rect width="${W}" height="${H}" fill="#fff"/>
    <text x="${bx}" y="${head * s * 0.42}" font-size="${fs * 1.2}" font-weight="800" font-family="Arial">${rxEsc(title)}</text>
    <text x="${bx}" y="${head * s * 0.42 + fs * 1.5}" font-size="${fs * 0.85}" fill="#475569" font-family="Arial">${rxEsc(subtitle)}</text>
    ${body}${north}${bar}${legend}</svg>`;
  return { svg, W, H };
}

function rxPNG(drawing) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas'); c.width = drawing.W; c.height = drawing.H;
      c.getContext('2d').drawImage(img, 0, 0);
      c.toBlob(b => b ? resolve(b) : reject(new Error('Could not make the image')), 'image/png');
    };
    img.onerror = () => reject(new Error('Could not draw the roof'));
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(drawing.svg);
  });
}

const rxFileBase = () => (rxAddress().split(',')[0].replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 50) || 'Roof');

async function rxSaveFile(blob, name, type) {
  const file = (typeof File === 'function') ? new File([blob], name, { type }) : null;
  if (file && navigator.canShare && navigator.canShare({ files: [file] }) && /iPhone|iPad|Android|RoofTraceProApp/i.test(navigator.userAgent)) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

// ── Measurement sheet: PDF + text ────────────────────────────────────────────
function rxSheetText(m) {
  const lines = [`ROOF MEASUREMENTS — ${rxAddress()}`, `Date: ${rxDate(document.getElementById('inspectionDate')?.value)}`, ''];
  rxRows(m).forEach(([k, v]) => lines.push(`${k}: ${v}`));
  lines.push('', 'FACETS');
  m.facets.forEach(f => lines.push(`${f.label}: ${f.pitch}, ${fmt(f.sloped, 0)} SF (${fmt(f.sloped / 100, 2)} SQ), plan ${fmt(f.flat, 0)} SF`));
  return lines.join('\n');
}

function rxSheetPDF(m, underlayDataUrl, drawing) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'pt', format: 'letter' });
  const Wp = doc.internal.pageSize.getWidth(), M = 40;
  let y = 46;
  doc.setFont(undefined, 'bold'); doc.setFontSize(16); doc.text('Roof Measurements for Xactimate', M, y);
  doc.setFont(undefined, 'normal'); doc.setFontSize(10); y += 18;
  doc.text(rxAddress(), M, y); y += 14;
  const claim = document.getElementById('claimNumber')?.value, insp = document.getElementById('inspectorName')?.value;
  doc.text([`Date: ${rxDate(document.getElementById('inspectionDate')?.value)}`, claim ? `Claim #: ${claim}` : '', insp ? `Inspector: ${insp}` : ''].filter(Boolean).join('    '), M, y);
  y += 22;

  // Main numbers
  doc.setFontSize(10.5);
  rxRows(m).forEach(([k, v], i) => {
    if (i % 2 === 0) { doc.setFillColor(243, 246, 251); doc.rect(M, y - 11, Wp - M * 2, 16, 'F'); }
    doc.setFont(undefined, k.startsWith('  ') ? 'normal' : 'bold'); doc.text(k.trim(), M + (k.startsWith('  ') ? 18 : 6), y);
    doc.setFont(undefined, 'normal'); doc.text(String(v), Wp - M - 6, y, { align: 'right' });
    y += 16;
  });

  // Facets table
  y += 14; doc.setFont(undefined, 'bold'); doc.setFontSize(12); doc.text('Facets', M, y); y += 14;
  doc.setFontSize(9.5);
  const cols = [M + 6, M + 170, M + 260, M + 370, Wp - M - 6];
  ['Facet', 'Pitch', 'Plan SF', 'Surface SF', 'Squares'].forEach((h, i) => doc.text(h, cols[i], y, { align: i >= 2 ? 'right' : 'left' }));
  y += 6; doc.setDrawColor(200); doc.line(M, y, Wp - M, y); y += 12;
  doc.setFont(undefined, 'normal');
  m.facets.forEach(f => {
    if (y > 740) { doc.addPage(); y = 50; }
    [f.label, f.pitch, fmt(f.flat, 0), fmt(f.sloped, 0), fmt(f.sloped / 100, 2)].forEach((v, i) => doc.text(String(v), cols[i], y, { align: i >= 2 ? 'right' : 'left' }));
    y += 14;
  });

  // Drawing on page 2
  if (underlayDataUrl && drawing) {
    doc.addPage();
    const maxW = Wp - M * 2, maxH = doc.internal.pageSize.getHeight() - M * 2;
    const k = Math.min(maxW / drawing.W, maxH / drawing.H);
    doc.addImage(underlayDataUrl, 'JPEG', M, M, drawing.W * k, drawing.H * k);
  }
  doc.setFontSize(8); doc.setTextColor(120);
  doc.text('Hip, valley and rake lengths are true (sloped) lengths. Verify on site.', M, doc.internal.pageSize.getHeight() - 24);
  return doc;
}

// ── The dialog ───────────────────────────────────────────────────────────────
async function openRoofXactimate() {
  if (!window.importedRoof && !facets.length && !RX_LINE_TYPES.some(t => t.layer().getLayers().length)) {
    alert('Measure or trace the roof first (⚡ Auto, or draw facets and lines).');
    return;
  }
  const m = rxMeasurements();
  const title = rxAddress();
  const drawing = window.importedRoof ? null : rxSVG(title, `Roof plan (top view) · ${m.facets.length} facets · ${fmt(m.squares, 2)} SQ · ${rxDate(document.getElementById('inspectionDate')?.value)}`);
  let pngBlob = null, pngUrl = '';
  if (drawing) { try { pngBlob = await rxPNG(drawing); pngUrl = URL.createObjectURL(pngBlob); } catch (e) { console.warn(e); } }

  document.getElementById('rxModal')?.remove();
  const el = document.createElement('div');
  el.id = 'rxModal';
  el.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:3000;display:flex;align-items:flex-start;justify-content:center;overflow-y:auto;padding:16px 10px';
  const rows = rxRows(m).map(([k, v]) => `<tr><td style="padding:6px 8px;${k.startsWith('  ') ? 'padding-left:22px;color:#94a3b8' : 'font-weight:600'}">${rxEsc(k.trim())}</td><td style="padding:6px 8px;text-align:right;font-weight:700">${rxEsc(v)}</td></tr>`).join('');
  const frows = m.facets.map(f => `<tr><td style="padding:5px 8px">${rxEsc(f.label)}</td><td style="padding:5px 8px">${rxEsc(f.pitch)}</td><td style="padding:5px 8px;text-align:right">${fmt(f.sloped, 0)} SF</td><td style="padding:5px 8px;text-align:right">${fmt(f.sloped / 100, 2)}</td></tr>`).join('');
  const btn = 'border:none;border-radius:8px;padding:11px 12px;font-weight:800;font-size:0.85em;cursor:pointer;color:white;flex:1;min-width:140px';
  el.innerHTML = `<div style="background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:14px;width:100%;max-width:640px;font-family:Arial,sans-serif">
    <div style="display:flex;justify-content:space-between;align-items:center;padding:14px 18px;border-bottom:1px solid #334155">
      <div style="font-weight:800;font-size:1.05em">📐 Send to Xactimate</div>
      <button onclick="document.getElementById('rxModal').remove()" style="background:none;border:none;color:#94a3b8;font-size:1.5em;cursor:pointer">×</button>
    </div>
    <div style="padding:16px 18px">
      <div style="font-size:0.78em;color:#94a3b8;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px">1 · Roof underlay</div>
      ${pngUrl ? `<img src="${pngUrl}" alt="Roof underlay" style="width:100%;background:#fff;border-radius:8px">` : window.importedRoof ? '<div style="color:#fbbf24;font-size:0.85em">Imported FirstMate numbers have no roof drawing. Use the FirstMate PDF diagram, or trace the roof here, for an underlay.</div>' : '<div style="color:#f87171">Could not draw the roof.</div>'}
      <div style="font-size:0.8em;color:#cbd5e1;margin:10px 0 12px;line-height:1.5">In Xactimate: open the estimate → <b>Sketch</b> → <b>Options</b> → <b>Import</b> → <b>Import Underlay Image</b>, pick this image, then click both ends of the <b>10 ft scale bar</b> and enter 10'. Trace the roof over it.</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button id="rxDlPng" style="${btn};background:#2563eb" ${pngBlob ? '' : 'disabled'}>⬇️ Download underlay (PNG)</button></div>

      <div style="font-size:0.78em;color:#94a3b8;text-transform:uppercase;letter-spacing:1px;margin:22px 0 8px">2 · Measurements</div>
      <table style="width:100%;border-collapse:collapse;font-size:0.88em;background:#1e293b;border-radius:8px;overflow:hidden">${rows}</table>
      <table style="width:100%;border-collapse:collapse;font-size:0.82em;margin-top:10px;background:#1e293b;border-radius:8px;overflow:hidden">
        <tr style="color:#94a3b8"><td style="padding:6px 8px">Facet</td><td style="padding:6px 8px">Pitch</td><td style="padding:6px 8px;text-align:right">Surface</td><td style="padding:6px 8px;text-align:right">SQ</td></tr>${frows}</table>
      <div style="font-size:0.75em;color:#94a3b8;margin-top:8px">Hip, valley and rake lengths are true sloped lengths where auto-measured.</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
        <button id="rxDlPdf" style="${btn};background:#16a34a">⬇️ Measurement sheet (PDF)</button>
        <button id="rxCopy" style="${btn};background:#334155">📋 Copy numbers</button>
      </div>
      <div id="rxMsg" style="font-size:0.8em;color:#86efac;margin-top:8px;min-height:1em"></div>
    </div></div>`;
  el.addEventListener('click', e => { if (e.target === el) el.remove(); });
  document.body.appendChild(el);

  const base = rxFileBase();
  el.querySelector('#rxDlPng').onclick = () => pngBlob && rxSaveFile(pngBlob, `${base}_Roof_Xactimate_underlay.png`, 'image/png');
  el.querySelector('#rxDlPdf').onclick = async () => {
    let dataUrl = null;
    if (pngBlob) dataUrl = await new Promise(r => {     // JPEG keeps the PDF small enough to email
      const img = new Image();
      img.onload = () => { const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
        const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0);
        r(c.toDataURL('image/jpeg', 0.85)); };
      img.onerror = () => r(null);
      img.src = pngUrl;
    });
    const doc = rxSheetPDF(m, dataUrl, drawing);
    rxSaveFile(doc.output('blob'), `${base}_Roof_Measurements.pdf`, 'application/pdf');
  };
  el.querySelector('#rxCopy').onclick = async () => {
    const txt = rxSheetText(m);
    try { await navigator.clipboard.writeText(txt); el.querySelector('#rxMsg').textContent = '✅ Copied — paste into notes or your estimate.'; }
    catch { el.querySelector('#rxMsg').textContent = 'Copy blocked by the browser — use the PDF instead.'; }
  };
}
window.openRoofXactimate = openRoofXactimate;
