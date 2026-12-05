/**
 * Read a FirstMate roof report PDF into RoofTrace measurements.
 * FirstMate PDFs are generated with jsPDF, so every number is real text. We read the
 * text items one by one (separated with "|") and pick values by their labels.
 * Diagrams in the PDF are pictures, so no geometry is taken — numbers only.
 */
const pdf = require('pdf-parse/lib/pdf-parse.js');

const num = v => { const m = String(v ?? '').replace(/,/g, '').match(/-?\d+(\.\d+)?/); return m ? parseFloat(m[0]) : null; };
const pitchKey = v => { const m = String(v ?? '').match(/(\d+)\s*\/\s*12/); return m ? `${m[1]}/12` : null; };

async function readTokens(buffer) {
  const render = page => page.getTextContent().then(tc => tc.items.map(i => i.str).join('|') + '|');
  const out = await pdf(buffer, { pagerender: render });
  return { tokens: out.text.split('|').map(s => s.trim()).filter(Boolean), pages: out.numpages, info: out.info || {} };
}

// value for "Label:" either in the same token ("Facets: 14") or the next one ("Hip:" "215'")
function labeled(tokens, label, from = 0) {
  const lc = label.toLowerCase();
  for (let i = from; i < tokens.length; i++) {
    const t = tokens[i], tl = t.toLowerCase();
    if (tl === lc || tl === lc + ':') return tokens[i + 1];
    if (tl.startsWith(lc + ':')) { const rest = t.slice(label.length + 1).trim(); return rest || tokens[i + 1]; }
  }
  return undefined;
}

async function parseFirstMate(buffer) {
  const { tokens, pages, info } = await readTokens(buffer);
  const creator = String(info.Creator || '');
  if (!/firstmate/i.test(creator) && !tokens.some(t => /MEASUREMENT BREAKDOWN/i.test(t))) {
    throw Object.assign(new Error("This doesn't look like a FirstMate roof report."), { status: 422 });
  }

  const r = { source: 'FirstMate', pages };
  r.address = tokens[0];
  const dm = (tokens[1] || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  r.reportDate = dm ? `${dm[1].padStart(2, '0')}-${dm[2].padStart(2, '0')}-${dm[3]}` : null;
  r.facets = num(labeled(tokens, 'Total Facets'));
  r.predominantPitch = pitchKey(labeled(tokens, 'Predominant Pitch'));
  r.squares = num(labeled(tokens, 'Total Squares (Net)'));

  // Pitch breakdown: Pitch | Area (SQ) | Percent triples
  r.pitchBreakdown = [];
  const pb = tokens.findIndex(t => /^PITCH BREAKDOWN$/i.test(t));
  if (pb >= 0) {
    let i = tokens.indexOf('Percent', pb) + 1;
    while (i > 0 && i + 2 < tokens.length && pitchKey(tokens[i]) && /^\d/.test(tokens[i + 1])) {
      const sq = num(tokens[i + 1]);
      r.pitchBreakdown.push({ pitch: pitchKey(tokens[i]), squares: sq, sqft: sq * 100, percent: num(tokens[i + 2]) });
      i += 3;
    }
  }

  // Project Summary key/value list (most complete): Roof Area, Facets, Pitch, Skylights, Chimneys, Ridge, …
  const kv = {};
  const ra = tokens.indexOf('Roof Area');
  if (ra >= 0) {
    for (let i = ra; i + 1 < tokens.length; i += 2) {
      const k = tokens[i], v = tokens[i + 1];
      if (!/^[\d,.]+(\s*(sq ft|ft))?$|^\d+\s*\/\s*12$/i.test(v)) break;
      kv[k.toLowerCase()] = v;
    }
  }
  const ft = (k, alt) => num(kv[k] ?? labeled(tokens, alt || k)) || 0;
  r.roofSqft = num(kv['roof area']) || (r.squares ? r.squares * 100 : null);
  r.lines = {
    ridge: ft('ridge', 'Ridge'), hip: ft('hip', 'Hip'), valley: ft('valley', 'Valley'),
    rake: ft('rake', 'Rake'), eaves: ft('eave', 'Eave'),
  };
  r.extras = {
    skylights: num(kv['skylights']) || 0,
    chimneys: num(kv['chimneys']) || 0,
    headwall: ft('headwall flashing', 'Headwall Flashing'),
    sidewall: ft('sidewall flashing', 'Sidewall Flashing'),
    transition: ft('transition', 'Transition'),
    step: (num(kv['chimney step']) || 0) + ft('step flashing', 'Step Flashing'),
    counter: num(kv['counter flashing']) || 0,
    chimneyApron: num(kv['chimney apron']) || 0,
    chimneyBackPan: num(kv['chimney back pan']) || 0,
    skylightLf: num(labeled(tokens, 'Skylight')) || 0,
  };

  // Ventilation page: footprint + attic estimate
  const fp = tokens.find(t => /Footprint:\s*[\d,]+/i.test(t));
  r.footprintSqft = fp ? num(fp.match(/Footprint:\s*([\d,.]+)/i)[1]) : null;
  const at = tokens.indexOf('Estimated Attic Area');
  r.atticSqft = at >= 0 ? num(tokens[at + 1]) : null;

  // Fallbacks / sanity
  if (!r.pitchBreakdown.length && r.predominantPitch && r.roofSqft) {
    r.pitchBreakdown = [{ pitch: r.predominantPitch, squares: r.roofSqft / 100, sqft: r.roofSqft, percent: 100 }];
  }
  if (!r.roofSqft && r.pitchBreakdown.length) r.roofSqft = r.pitchBreakdown.reduce((s, p) => s + p.sqft, 0);
  if (!r.roofSqft) throw Object.assign(new Error("Couldn't find the roof area in this report."), { status: 422 });
  // prefer exact sq ft per pitch from the summary table when present ("Area (sq ft)" row)
  const pr = tokens.indexOf('Pitch', tokens.indexOf('Project Summary'));
  if (pr >= 0) {
    const heads = []; let i = pr + 1;
    while (pitchKey(tokens[i])) heads.push(pitchKey(tokens[i++]));
    if (tokens[i] === 'Area (sq ft)') heads.forEach((p, j) => {
      const row = r.pitchBreakdown.find(x => x.pitch === p);
      const v = num(tokens[i + 1 + j]);
      if (row && v) { row.sqft = v; row.squares = v / 100; }
    });
  }
  return r;
}

module.exports = { parseFirstMate };
