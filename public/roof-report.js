/* RoofTrace Pro — Roof Measurement Report (multi-page PDF).
   Pages: Summary · Top View · Pitch Diagram · Area Diagram · Line Measurements ·
   Project Summary (waste table) · Steep-Slope Materials · Low-Slope Materials
   (when present) · Ventilation · Notes.
   Uses the current tracing (auto-measured or hand-drawn). Loaded after roof-xact.js
   (uses rxGeometry, rxMeasurements, rxCentroid, rxAddress, rxDate, rxFtIn, rxEsc,
   rxPNG, rxSaveFile, rxFileBase, RX_LINE_TYPES). */

const RR_WASTE = [0, 7, 10, 12, 14, 17, 22];
const RR_MAT_WASTE = [0, 7, 12, 17];
const RR_PITCH_COLORS = ['#2563eb', '#16a34a', '#d97706', '#7c3aed', '#dc2626', '#0891b2', '#db2777', '#65a30d', '#9333ea', '#ea580c'];
const rrRise = p => parseInt(String(p)) || 0;   // "7/12" → 7

// ── Diagram renderer (one drawing, several "views") ─────────────────────────
// mode: 'top' (lines + lengths + facet letters), 'pitch', 'area', 'lines'
function rrDiagram(mode, maxPx = 1800) {
  const g = rxGeometry();
  if (!g) return null;
  const margin = 8;
  const ftW = g.w + margin * 2, ftH = g.h + margin * 2;
  const s = Math.min(14, maxPx / Math.max(ftW, ftH));
  const W = Math.round(ftW * s), H = Math.round(ftH * s);
  const k = Math.max(W, H) / 600;            // keep text/lines readable once shrunk onto the page
  const fs = 12 * k;
  const P = p => [((margin + p[0]) * s).toFixed(1), ((margin + p[1]) * s).toFixed(1)];
  const pitches = [...new Set(g.polys.map(p => p.f.pitch))].sort((a, b) => rrRise(b) - rrRise(a));
  const pitchColor = pt => RR_PITCH_COLORS[pitches.indexOf(pt) % RR_PITCH_COLORS.length];

  let out = '';
  g.polys.forEach(p => {
    const fill = mode === 'pitch' ? pitchColor(p.f.pitch) : '#e2e8f0';
    const op = mode === 'pitch' ? 0.35 : 1;
    out += `<polygon points="${p.pts.map(P).map(q => q.join(',')).join(' ')}" fill="${fill}" fill-opacity="${op}" stroke="#0f172a" stroke-width="${(1.6 * k).toFixed(1)}" stroke-linejoin="round"/>`;
  });
  if (mode === 'top' || mode === 'lines') {
    g.lines.forEach(l => {
      out += `<polyline points="${l.pts.map(P).map(q => q.join(',')).join(' ')}" fill="none" stroke="${l.t.color}" stroke-width="${((mode === 'lines' ? 3.2 : 2.6) * k).toFixed(1)}" stroke-linecap="round"/>`;
    });
    g.lines.forEach(l => {
      if (l.ft < 3) return;
      const a = l.pts[0], b = l.pts[l.pts.length - 1];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      const dx = (b[0] - a[0]) / len, dy = (b[1] - a[1]) / len;
      const off = fs * 0.75 / s;   // ft
      const m = P([(a[0] + b[0]) / 2 - dy * off, (a[1] + b[1]) / 2 + dx * off]);
      let ang = Math.atan2(dy, dx) * 180 / Math.PI;
      if (ang > 90) ang -= 180; if (ang < -90) ang += 180;
      out += `<text x="${m[0]}" y="${m[1]}" transform="rotate(${ang.toFixed(1)} ${m[0]} ${m[1]})" text-anchor="middle" dominant-baseline="middle" font-size="${fs * 0.85}" font-weight="700" fill="${l.t.color}" font-family="Arial" paint-order="stroke" stroke="#fff" stroke-width="${(3 * k).toFixed(1)}">${Math.round(l.ft)}'</text>`;
    });
  }
  if (mode !== 'lines') {
    g.polys.forEach(p => {
      const c = P(rxCentroid(p.pts));
      const txt = mode === 'pitch' ? p.f.pitch.replace('/12', '') : mode === 'area' ? fmt(p.f.slopedSqFt, 0) : p.f.label.replace(/^Facet\s*/i, '');
      out += `<text x="${c[0]}" y="${c[1]}" text-anchor="middle" dominant-baseline="middle" font-size="${fs * (mode === 'top' ? 1.05 : 1)}" font-weight="800" fill="#0f172a" font-family="Arial" paint-order="stroke" stroke="#fff" stroke-width="${(3 * k).toFixed(1)}">${rxEsc(txt)}</text>`;
    });
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#fff"/>${out}</svg>`;
  return { svg, W, H, pitches, pitchColor };
}

async function rrJPEG(drawing) {
  const blob = await rxPNG(drawing);
  const url = URL.createObjectURL(blob);
  try {
    return await new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => { const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
        const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0);
        res(c.toDataURL('image/jpeg', 0.88)); };
      img.onerror = () => rej(new Error('Could not draw the roof'));
      img.src = url;
    });
  } finally { URL.revokeObjectURL(url); }
}

// Facet list / count, whether traced here or imported from a FirstMate report
const rrImported = () => window.importedRoof || null;
function rrFacetList() {
  const r = rrImported();
  if (!r) return facets;
  return r.pitchBreakdown.map(p => ({ label: `${p.pitch} sections`, pitch: p.pitch, slopedSqFt: p.sqft, flatSqFt: p.sqft / (pitchMultipliers[p.pitch] || 1) }));
}
const rrFacetCount = () => rrImported() ? (rrImported().facets || rrFacetList().length) : facets.length;

// ── Quantities ───────────────────────────────────────────────────────────────
function rrData() {
  const m = rxMeasurements();
  const fl = rrFacetList();
  const steep = fl.filter(f => rrRise(f.pitch) > 2), low = fl.filter(f => rrRise(f.pitch) <= 2);
  const steepSF = steep.reduce((s, f) => s + f.slopedSqFt, 0), lowSF = low.reduce((s, f) => s + f.slopedSqFt, 0);
  const pitchRows = Object.entries(m.byPitch).sort((a, b) => b[1] - a[1])
    .map(([p, sf]) => ({ pitch: p, sf, sq: sf / 100, pct: m.sloped ? sf / m.sloped * 100 : 0 }));
  // Ventilation (attic floor ≈ plan area under the steep-slope roof)
  const attic = (rrImported() && rrImported().atticSqft) || steep.reduce((s, f) => s + f.flatSqFt, 0) || m.flat;
  const nfva300 = attic * 144 / 300, nfva150 = attic * 144 / 150;
  return { m, steepSF, lowSF, pitchRows, attic, nfva300, nfva150, x: rxExtras() };
}

const rrCeil = v => Math.max(0, Math.ceil(v - 1e-9));

function rrSteepMaterials(d) {
  const sq = d.steepSF / 100, m = d.m;
  const iceSF = (m.eaves + m.valley) * 3;   // 36" along eaves and in valleys
  const rows = [
    ['Shingles', null],
    ['Architectural shingles (3 bundles / SQ)', 'bundle', w => rrCeil(sq * (1 + w) * 3)],
    ['Starter', null],
    ['Starter strip (~120 LF / bundle, eaves + rakes)', 'bundle', w => rrCeil((m.eaves + m.rake) * (1 + w) / 120)],
    ['Hip & Ridge Cap', null],
    ['Hip & ridge cap (~25 LF / bundle)', 'bundle', w => rrCeil((m.ridge + m.hip) * (1 + w) / 25)],
    ['Underlayment', null],
    ['Synthetic underlayment (10 SQ / roll)', 'roll', w => rrCeil(sq * (1 + w) / 10)],
    [`Ice & water shield, 36" at eaves + valleys (${fmt(iceSF, 0)} SF, 200 SF / roll)`, 'roll', w => rrCeil(iceSF * (1 + w) / 200)],
    ['Metals & Flashing', null],
    ['Eave drip edge (10 ft)', 'piece', w => rrCeil(m.eaves * (1 + w) / 10)],
    ['Rake drip edge (10 ft)', 'piece', w => rrCeil(m.rake * (1 + w) / 10)],
    ['Valley metal W (10 ft)', 'piece', w => rrCeil(m.valley * (1 + w) / 10)],
    ...(d.x.step ? [['Step flashing 5×7 (one per 5" course ~2.4 per LF)', 'piece', w => rrCeil(d.x.step * 2.4 * (1 + w))]] : []),
    ...(d.x.headwall ? [['Headwall flashing (10 ft)', 'piece', w => rrCeil(d.x.headwall * (1 + w) / 10)]] : []),
    ...(d.x.sidewall ? [['Sidewall / counter flashing (10 ft)', 'piece', w => rrCeil(d.x.sidewall * (1 + w) / 10)]] : []),
    ...(d.x.chimneys ? [['Chimney flashing kit (apron, steps, back pan, counter)', 'ea', () => d.x.chimneys]] : []),
    ...(d.x.skylights ? [['Skylight flashing kit', 'kit', () => d.x.skylights]] : []),
    ...(d.x.pipejacks ? [['Pipe jack / plumbing vent boot', 'ea', () => d.x.pipejacks]] : []),
    ['Ventilation', null],
    ['Ridge vent (4 ft sections)', 'piece', w => rrCeil(m.ridge * (1 + w) / 4)],
    ...(d.x.vents ? [['Roof vents (replace in kind)', 'ea', () => d.x.vents]] : []),
    ['Accessories', null],
    ['Coil nails 1-1/4" (~20 SQ / box)', 'box', w => rrCeil(sq * (1 + w) / 20)],
    ['Plastic cap nails (~40 SQ / box)', 'box', w => rrCeil(sq * (1 + w) / 40)],
    ['Roofing caulk', 'tube', w => rrCeil(sq * (1 + w) / 20)],
  ];
  return rows;
}

// ── PDF ──────────────────────────────────────────────────────────────────────
async function generateRoofReport() {
  if (!rrImported() && !facets.length) { alert('Measure or trace the roof first (⚡ Auto, or draw facets).'); return; }
  const btns = document.querySelectorAll('.rr-btn');
  btns.forEach(b => { b.dataset.l = b.dataset.l || b.innerHTML; b.innerHTML = '⏳ Building report…'; b.disabled = true; });
  try {
    const d = rrData(), m = d.m;
    const addr = rxAddress();
    const date = rxDate(document.getElementById('inspectionDate')?.value);
    const claim = document.getElementById('claimNumber')?.value || '';
    const insp = document.getElementById('inspectorName')?.value || '';
    const company = document.getElementById('companyName')?.value || '';
    const views = {};
    for (const v of (rrImported() ? [] : ['top', 'pitch', 'area', 'lines'])) {
      const dg = rrDiagram(v);
      views[v] = dg ? { dg, img: await rrJPEG(dg) } : null;
    }

    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: 'pt', format: 'letter' });
    const PW = doc.internal.pageSize.getWidth(), PH = doc.internal.pageSize.getHeight(), M = 36;
    const NAVY = [15, 23, 42], AMBER = [245, 158, 11], GREY = [100, 116, 139], ROW = [243, 246, 251];
    let page = 0;

    const header = (title) => {
      if (page++) doc.addPage();
      doc.setFillColor(...NAVY); doc.rect(0, 0, PW, 52, 'F');
      doc.setFillColor(...AMBER); doc.rect(0, 52, PW, 3, 'F');
      doc.setTextColor(255); doc.setFont(undefined, 'bold'); doc.setFontSize(15); doc.text(title, M, 33);
      doc.setFont(undefined, 'normal'); doc.setFontSize(8.5);
      doc.text(addr, PW - M, 24, { align: 'right' }); doc.text(date, PW - M, 37, { align: 'right' });
      doc.setTextColor(...GREY); doc.setFontSize(7.5);
      doc.text(`RoofTrace Pro${company ? ' · ' + company : ''} · Page ${page}`, PW / 2, PH - 18, { align: 'center' });
      doc.setTextColor(0);
      return 76;
    };
    const north = (x, y) => {
      doc.setFillColor(0); doc.triangle(x, y - 12, x - 6, y + 6, x + 6, y + 6, 'F');
      doc.setFontSize(9); doc.setFont(undefined, 'bold'); doc.text('N', x, y + 18, { align: 'center' }); doc.setFont(undefined, 'normal');
    };
    const image = (v, x, y, w, h) => {
      if (!views[v]) return y;
      const { dg, img } = views[v];
      const k = Math.min(w / dg.W, h / dg.H);
      const iw = dg.W * k, ih = dg.H * k;
      doc.addImage(img, 'JPEG', x + (w - iw) / 2, y, iw, ih);
      north(x + w - 10, y + 16);
      return y + ih;
    };
    const box = (title, rows, x, y, w) => {
      doc.setFillColor(...NAVY); doc.rect(x, y, w, 18, 'F');
      doc.setTextColor(255); doc.setFont(undefined, 'bold'); doc.setFontSize(9.5); doc.text(title, x + 8, y + 12.5);
      doc.setTextColor(0); y += 18;
      rows.forEach(([k, v], i) => {
        if (i % 2 === 0) { doc.setFillColor(...ROW); doc.rect(x, y, w, 16, 'F'); }
        doc.setFont(undefined, 'normal'); doc.setFontSize(9); doc.text(String(k), x + 8, y + 11);
        doc.setFont(undefined, 'bold'); doc.text(String(v), x + w - 8, y + 11, { align: 'right' });
        y += 16;
      });
      doc.setFont(undefined, 'normal');
      return y;
    };
    const table = (head, rows, x, y, widths, opts = {}) => {
      const w = widths.reduce((a, b) => a + b, 0);
      doc.setFillColor(...NAVY); doc.rect(x, y, w, 17, 'F');
      doc.setTextColor(255); doc.setFont(undefined, 'bold'); doc.setFontSize(8.5);
      let cx = x; head.forEach((h, i) => { doc.text(String(h), i ? cx + widths[i] - 6 : cx + 6, y + 11.5, { align: i ? 'right' : 'left' }); cx += widths[i]; });
      doc.setTextColor(0); y += 17;
      rows.forEach((r, ri) => {
        if (y > PH - 50) { y = header(opts.contTitle || 'Continued'); }
        const section = r.length === 1;
        if (section) {
          doc.setFont(undefined, 'bold'); doc.setFontSize(8.5); doc.setTextColor(...GREY);
          doc.text(String(r[0]).toUpperCase(), x + 6, y + 12); doc.setTextColor(0); y += 16; return;
        }
        if (ri % 2 === 0) { doc.setFillColor(...ROW); doc.rect(x, y, w, 15, 'F'); }
        doc.setFont(undefined, 'normal'); doc.setFontSize(8.5);
        let cx2 = x; r.forEach((c, i) => {
          const txt = String(c);
          const fitted = i ? txt : doc.splitTextToSize(txt, widths[0] - 10)[0];
          doc.text(fitted, i ? cx2 + widths[i] - 6 : cx2 + 6, y + 10.5, { align: i ? 'right' : 'left' });
          cx2 += widths[i];
        });
        y += 15;
      });
      return y;
    };
    const LF = v => v ? `${Math.round(v)}'` : '0\'';

    // 1 · Summary
    let y = header('Roof Measurement Report');
    doc.setFont(undefined, 'bold'); doc.setFontSize(13); doc.text(addr, M, y); y += 14;
    doc.setFont(undefined, 'normal'); doc.setFontSize(9); doc.setTextColor(...GREY);
    doc.text([`Report date: ${date}`, claim && `Claim #: ${claim}`, insp && `Inspector: ${insp}`].filter(Boolean).join('     '), M, y);
    doc.setTextColor(0); y += 12;
    let imgBottom;
    if (rrImported()) {
      const r = rrImported();
      doc.setFillColor(254, 243, 199); doc.rect(M, y, PW - M * 2, 46, 'F');
      doc.setFontSize(9.5); doc.setFont(undefined, 'bold'); doc.text('Measurements imported from a FirstMate roof report', M + 10, y + 18);
      doc.setFont(undefined, 'normal'); doc.setFontSize(8.5);
      doc.text(`${r.address} · report date ${r.reportDate || '—'} · footprint ${r.footprintSqft ? fmt(r.footprintSqft, 0) + ' sq ft' : '—'}`, M + 10, y + 33);
      imgBottom = y + 46;
    } else imgBottom = image('top', M, y, PW - M * 2, 330);
    y = imgBottom + 16;
    const colW = (PW - M * 2 - 14) / 2;
    const left = box('PROJECT SUMMARY', [
      ['Total facets', rrFacetCount()],
      ['Predominant pitch', m.predominant],
      ['Roof area', `${fmt(m.sloped, 0)} sq ft`],
      ['Total squares (net)', fmt(m.squares, 2)],
      ['Total squares (12% waste)', fmt(m.squares * 1.12, 2)],
    ], M, y, colW);
    const right = box('MEASUREMENT BREAKDOWN', [
      ['Ridge', LF(m.ridge)], ['Hip', LF(m.hip)], ['Valley', LF(m.valley)],
      ['Eave', LF(m.eaves)], ['Rake', LF(m.rake)], ['Drip edge (eave + rake)', LF(m.drip)],
      ...rxExtraRows(),
    ], M + colW + 14, y, colW);
    y = Math.max(left, right) + 14;
    doc.setFontSize(7.5); doc.setTextColor(...GREY);
    doc.text('Hip, valley and rake lengths are true (sloped) lengths where auto-measured. Measurements from aerial imagery; verify on site.', M, y);
    const asm = window.assumedRoof;
    if (asm && facets.some(f => f.assumed)) {
      y += 14; doc.setTextColor(180, 83, 9); doc.setFont(undefined, 'bold'); doc.setFontSize(8.5);
      doc.text(doc.splitTextToSize(`Includes ${fmt(asm.sqft, 0)} sq ft of ASSUMED roof (hidden by trees) at ${asm.pitch} and ${fmt(asm.eaveFt, 0)} ft of assumed eave, drawn from the building outline. Verify on site.`, PW - M * 2), M, y);
      doc.setFont(undefined, 'normal'); doc.setTextColor(0);
    }
    const cov = window.autoCoverage;
    if (cov && cov.ratio < 0.9 && !(asm && facets.some(f => f.assumed))) {
      y += 14; doc.setTextColor(185, 28, 28); doc.setFont(undefined, 'bold'); doc.setFontSize(8.5);
      doc.text(doc.splitTextToSize(`Coverage warning: the auto-measurement covered ${Math.round(cov.ratio * 100)}% of the building footprint (${fmt(cov.planSF, 0)} of ${fmt(cov.footSF, 0)} sq ft). Part of the roof may be hidden by trees and missing from these totals unless traced by hand.`, PW - M * 2), M, y);
      doc.setFont(undefined, 'normal');
    }
    doc.setTextColor(0);

    let bottom;
    if (!rrImported()) {
    // 2 · Top view
    y = header('Top View');
    image('top', M, y, PW - M * 2, PH - y - 80);
    // legend
    let lx = M; const ly = PH - 52;
    RX_LINE_TYPES.filter(t => t.layer().getLayers().length).forEach(t => {
      const rgb = t.color.match(/\w\w/g).map(h => parseInt(h, 16));
      doc.setDrawColor(...rgb); doc.setLineWidth(3); doc.line(lx, ly, lx + 18, ly); doc.setLineWidth(1); doc.setDrawColor(0);
      doc.setFontSize(8.5); doc.text(t.label, lx + 22, ly + 3); lx += 80;
    });

    // 3 · Pitch diagram
    y = header('Pitch Diagram');
    bottom = image('pitch', M, y, PW - M * 2, 430) + 16;
    table(['Pitch', 'Area (SQ)', 'Area (sq ft)', 'Percent'],
      d.pitchRows.map(r => [r.pitch, fmt(r.sq, 2), fmt(r.sf, 0), `${Math.round(r.pct)}%`]), M, bottom, [200, 110, 110, PW - M * 2 - 420]);

    // 4 · Area diagram
    y = header('Area Diagram');
    bottom = image('area', M, y, PW - M * 2, 400) + 16;
    table(['Facet', 'Pitch', 'Plan sq ft', 'Roof sq ft', 'Squares'],
      rrFacetList().map(f => [f.label + (f.assumed ? ' (assumed)' : ''), f.pitch, fmt(f.flatSqFt, 0), fmt(f.slopedSqFt, 0), fmt(f.slopedSqFt / 100, 2)]),
      M, bottom, [180, 80, 100, 100, PW - M * 2 - 460], { contTitle: 'Area Diagram (continued)' });

    // 5 · Line measurements
    y = header('Line Measurements');
    bottom = image('lines', M, y, PW - M * 2, 420) + 16;
    box('LINE DETAILS', [
      ['Facets', rrFacetCount()], ['Squares without waste', fmt(m.squares, 1)], ['Squares with 12% waste', fmt(m.squares * 1.12, 1)],
      ['Eave', LF(m.eaves)], ['Hip', LF(m.hip)], ['Ridge', LF(m.ridge)], ['Valley', LF(m.valley)], ['Rake', LF(m.rake)],
      ['Ridge + hip (cap)', LF(m.ridge + m.hip)], ['Drip edge', LF(m.drip)],
    ], M, bottom, PW - M * 2);

    }

    // 6 · Project summary
    y = header('Project Summary');
    y = table(['Pitch', ...d.pitchRows.map(r => r.pitch)],
      [['Area (sq ft)', ...d.pitchRows.map(r => fmt(r.sf, 0))], ['Percent', ...d.pitchRows.map(r => `${Math.round(r.pct)}%`)]],
      M, y, [140, ...d.pitchRows.map(() => Math.max(50, (PW - M * 2 - 140) / Math.max(1, d.pitchRows.length)))]) + 16;
    const ww = (PW - M * 2 - 120) / RR_WASTE.length;
    y = table(['Waste', ...RR_WASTE.map(w => `${w}%`)], [
      ['Area (sq ft)', ...RR_WASTE.map(w => fmt(m.sloped * (1 + w / 100), 0))],
      ['Squares', ...RR_WASTE.map(w => rrCeil(m.squares * (1 + w / 100)))],
    ], M, y, [120, ...RR_WASTE.map(() => ww)]) + 16;
    box('TOTALS', [
      ['Roof area', `${fmt(m.sloped, 0)} sq ft`], ['Facets', rrFacetCount()], ['Predominant pitch', m.predominant],
      ['Ridge', LF(m.ridge)], ['Hip', LF(m.hip)], ['Valley', LF(m.valley)], ['Rake', LF(m.rake)], ['Eave', LF(m.eaves)],
      ...rxExtraRows(),
    ], M, y, PW - M * 2);

    // 7 · Steep-slope materials
    if (d.steepSF > 0) {
      y = header('Steep-Slope Materials');
      doc.setFontSize(9); doc.setTextColor(...GREY);
      doc.text(`Steep-slope area (above 2/12): ${fmt(d.steepSF, 0)} sq ft (${fmt(d.steepSF / 100, 2)} SQ). Quantities rounded up.`, M, y); doc.setTextColor(0); y += 12;
      const rows = rrSteepMaterials(d).map(r => r[1] == null ? [r[0]] : [r[0], r[1], ...RR_MAT_WASTE.map(w => r[2](w / 100))]);
      table(['Material', 'Unit', ...RR_MAT_WASTE.map(w => `${w}%`)], rows, M, y, [270, 50, 50, 50, 50, PW - M * 2 - 470], { contTitle: 'Steep-Slope Materials (continued)' });
    }

    // 8 · Low-slope materials
    if (d.lowSF > 0) {
      y = header('Low-Slope Materials');
      const sq12 = d.lowSF * 1.12 / 100;
      doc.setFontSize(9); doc.setTextColor(...GREY);
      doc.text(`Low-slope area (2/12 and below): ${fmt(d.lowSF, 1)} sq ft (${fmt(d.lowSF / 100, 2)} SQ). Quantities include 12% waste.`, M, y); doc.setTextColor(0); y += 12;
      table(['Material', 'Unit', 'TPO', 'EPDM', 'Mod Bit'], [
        ['Membrane System'],
        ['Membrane, 10 ft × 100 ft roll (TPO / EPDM)', 'roll', rrCeil(sq12 / 10), rrCeil(sq12 / 10), '—'],
        ['Modified bitumen cap sheet (~1 SQ / roll)', 'roll', '—', '—', rrCeil(sq12)],
        ['Insulation & Cover Board'],
        ['Cover board 4 ft × 8 ft', 'sheet', rrCeil(d.lowSF * 1.12 / 32), rrCeil(d.lowSF * 1.12 / 32), rrCeil(d.lowSF * 1.12 / 32)],
        ['Polyiso insulation 4 ft × 8 ft', 'sheet', rrCeil(d.lowSF * 1.12 / 32), rrCeil(d.lowSF * 1.12 / 32), rrCeil(d.lowSF * 1.12 / 32)],
        ['Accessories'],
        ['Bonding adhesive (~60 sq ft / gal, adhered)', 'gal', rrCeil(d.lowSF * 1.12 / 60), rrCeil(d.lowSF * 1.12 / 60), '—'],
        ['Sealant / caulk', 'tube', rrCeil(sq12 + 1), rrCeil(sq12 + 1), rrCeil(sq12 + 1)],
      ], M, y, [270, 60, 70, 70, PW - M * 2 - 470]);
    }

    // 9 · Ventilation
    y = header('Ventilation');
    const ex300 = d.nfva300 / 2, ex150 = d.nfva150 / 2;
    const left2 = box('VENTILATION SUMMARY', [
      ['Estimated attic floor area', `${fmt(d.attic, 0)} sq ft`],
      ['NFVA at 1/300', `${fmt(d.nfva300, 0)} sq in`],
      ['  Exhaust / intake (each)', `${fmt(ex300, 0)} sq in`],
      ['NFVA at 1/150 (recommended)', `${fmt(d.nfva150, 0)} sq in`],
      ['  Exhaust / intake (each)', `${fmt(ex150, 0)} sq in`],
    ], M, y, colW);
    const ridgeNeeded = ex300 / 18;
    const right2 = box('EXHAUST OPTIONS (1/300)', [
      ['Ridge vent needed (18 sq in / LF)', `${Math.ceil(ridgeNeeded)}'`],
      ['Ridge available', LF(m.ridge)],
      [m.ridge >= ridgeNeeded ? 'Ridge vent covers exhaust' : 'Shortfall', m.ridge >= ridgeNeeded ? 'Yes' : `${fmt((ridgeNeeded - m.ridge) * 18, 0)} sq in`],
      ['Box vents (50 sq in each)', `${rrCeil(ex300 / 50)} vents`],
    ], M + colW + 14, y, colW);
    y = Math.max(left2, right2) + 14;
    box('INTAKE PRODUCTS (1/300)', [
      ['Vented drip edge (9 sq in / ft)', `${rrCeil(ex300 / 9)} ft`],
      ['Soffit vent (9 sq in / ft)', `${rrCeil(ex300 / 9)} ft`],
      ['Bird blocks (~3.5 sq in each)', `${rrCeil(ex300 / 3.5)} ea`],
    ], M, y, PW - M * 2);
    doc.setFontSize(7.5); doc.setTextColor(...GREY);
    doc.text(doc.splitTextToSize('Attic floor area is estimated from the plan area under the steep-slope roof. Ventilation quantities are for estimating only; verify local code, attic size and intake/exhaust balance before installing. Exhaust should never exceed intake.', PW - M * 2), M, PH - 70);
    doc.setTextColor(0);

    // 10 · Notes
    y = header('Notes');
    bottom = (rrImported() ? y : image('top', M, y, PW - M * 2, 260)) + 10;
    doc.setFontSize(10); doc.setFont(undefined, 'bold');
    doc.text(`${fmt(m.squares * 1.12, 2)} SQ (12% waste) · ${m.predominant} · ${rrFacetCount()} facets`, PW / 2, bottom + 6, { align: 'center' });
    doc.setFont(undefined, 'normal'); doc.setDrawColor(200);
    for (let ly2 = bottom + 34; ly2 < PH - 50; ly2 += 24) doc.line(M, ly2, PW - M, ly2);

    rxSaveFile(doc.output('blob'), `${rxFileBase()}_Roof_Report.pdf`, 'application/pdf');
  } catch (e) {
    console.error(e);
    alert('Could not build the report: ' + e.message);
  } finally {
    btns.forEach(b => { b.innerHTML = b.dataset.l; b.disabled = false; });
  }
}
window.generateRoofReport = generateRoofReport;
