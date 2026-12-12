/**
 * Accuracy Check (admin): houses with trusted measurements (EagleView / Xactimate / FirstMate)
 * used as answer keys for Auto-Measure. Run Auto-Measure on each, compare, keep every run.
 *
 *   GET    /api/admin/accuracy            list houses + latest run + summary
 *   POST   /api/admin/accuracy            add a house { address, truth:{...}, source, notes }
 *   PATCH  /api/admin/accuracy/:id        edit (address, lat/lng pin, truth, notes)
 *   DELETE /api/admin/accuracy/:id
 *   POST   /api/admin/accuracy/:id/run    locate (if needed) + Auto-Measure + compare
 *   POST   /api/admin/accuracy/run-all
 *   GET    /api/admin/accuracy/export     everything as JSON (for tuning)
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const Datastore = require('nedb-promises');
const { requireAuth, requireAdmin } = require('../auth');
const { autoMeasure, ENGINE_VERSION } = require('../lib/autoRoof');

const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH
  ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'data')
  : path.join(__dirname, '..', 'data');
const bench = Datastore.create({ filename: path.join(DATA_DIR, 'accuracy.db'), autoload: true });
const RAW_DIR = path.join(DATA_DIR, 'accuracy-raw');   // Google's raw answers per house, for offline tuning

const router = express.Router();
router.use(requireAuth, requireAdmin);
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error('[accuracy]', e.message); res.status(e.status || 500).json({ error: e.message }); });

const METRICS = ['surface', 'squares', 'perimeter', 'ridge', 'hip', 'valley', 'eave', 'rake'];
const num = v => (v === '' || v == null || !Number.isFinite(+v) ? null : +v);
function cleanTruth(t = {}) {
  const out = {};
  METRICS.forEach(k => { const v = num(t[k]); if (v != null && v > 0) out[k] = v; });
  if (out.surface && !out.squares) out.squares = +(out.surface / 100).toFixed(2);
  return out;
}

// ── locating an address: Google (rooftop) first when the key allows it, then the Census geocoder ──
async function geocode(address) {
  const key = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_SOLAR_API_KEY;
  if (key) {
    try {
      const r = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${key}`);
      const j = await r.json();
      const g = j.results && j.results[0];
      if (g) return { lat: g.geometry.location.lat, lng: g.geometry.location.lng, via: 'google', precision: g.geometry.location_type };
      if (j.status && j.status !== 'ZERO_RESULTS') console.log('[accuracy] google geocode:', j.status, j.error_message || '');
    } catch (e) { console.log('[accuracy] google geocode failed:', e.message); }
  }
  const url = `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=${encodeURIComponent(address)}&benchmark=Public_AR_Current&format=json`;
  const r = await fetch(url);
  const j = await r.json();
  const m = j?.result?.addressMatches?.[0];
  if (!m) { const e = new Error(`Could not find "${address}". Drop the pin on the roof instead.`); e.status = 422; throw e; }
  return { lat: m.coordinates.y, lng: m.coordinates.x, via: 'census', precision: 'street' };
}

// What Auto-Measure says, in the same terms as the answer key
function summarize(result) {
  const sum = a => a.reduce((s, x) => s + (x || 0), 0);
  const lines = result.lines || {};
  const len = k => +sum((lines[k] || []).map(l => l.ft)).toFixed(1);
  const surface = +sum(result.facets.map(f => f.slopedSqFt)).toFixed(1);
  const out = {
    surface, squares: +(surface / 100).toFixed(2),
    ridge: len('ridge'), hip: len('hip'), valley: len('valley'), eave: len('eaves'), rake: len('rake'),
    facets: result.facets.length, outlines: !!result.outlines, googleSegments: result.googleSegments || result.facets.length,
    imageryQuality: result.imageryQuality, imageryDate: result.imageryDate,
  };
  out.perimeter = +(out.eave + out.rake).toFixed(1);
  const pitches = result.facets.map(f => Math.round(Math.tan((f.pitchDeg || 0) * Math.PI / 180) * 12));
  out.pitches = [...new Set(pitches)].sort((a, b) => a - b);
  return out;
}

function compare(truth, auto) {
  const diff = {};
  METRICS.forEach(k => {
    if (truth[k] == null) return;
    const a = auto[k] || 0;
    diff[k] = { truth: truth[k], auto: a, pct: truth[k] ? +(((a - truth[k]) / truth[k]) * 100).toFixed(1) : null };
  });
  return diff;
}

async function runOne(doc) {
  let { lat, lng } = doc;
  let located = doc.located;
  if (lat == null || lng == null) {
    const g = await geocode(doc.address);
    lat = g.lat; lng = g.lng; located = g;
    await bench.update({ _id: doc._id }, { $set: { lat, lng, located: g } });
  }
  const key = process.env.GOOGLE_SOLAR_API_KEY;
  const t0 = Date.now();
  let run;
  try {
    const capture = {};
    const result = await autoMeasure(lat, lng, key, { capture });
    saveRaw(doc, capture);
    const auto = summarize(result);
    run = { at: new Date(), engine: ENGINE_VERSION, ms: Date.now() - t0, lat, lng, auto, diff: compare(doc.truth, auto) };
  } catch (e) {
    run = { at: new Date(), engine: ENGINE_VERSION, ms: Date.now() - t0, lat, lng, error: e.message };
  }
  await bench.update({ _id: doc._id }, { $push: { runs: run } });
  console.log('[accuracy] ' + JSON.stringify({ address: doc.address, engine: run.engine, located: located && located.via, error: run.error,
    diff: run.diff && Object.fromEntries(Object.entries(run.diff).map(([k, v]) => [k, `${v.auto} vs ${v.truth} (${v.pct > 0 ? '+' : ''}${v.pct}%)`])) }));
  return run;
}

function saveRaw(doc, cap) {
  try {
    const dir = path.join(RAW_DIR, doc._id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'house.json'), JSON.stringify({ address: doc.address, truth: doc.truth, notes: doc.notes, source: doc.source,
      lat: cap.lat, lng: cap.lng, dataLayers: cap.dataLayers, buildingInsights: cap.buildingInsights }));
    for (const k of ['dsm', 'mask', 'rgb']) if (cap[k]) fs.writeFileSync(path.join(dir, k + '.tif'), cap[k]);
  } catch (e) { console.error('[accuracy] could not save raw data:', e.message); }
}

// Minimal tar writer (ustar) so the tuning data downloads as one .tar.gz without extra packages
function tarEntry(name, data) {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 99), 0);
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
  h.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136);
  h.write('        ', 148); h.write('0', 156); h.write('ustar\0', 257); h.write('00', 263);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([h, data, pad]);
}

function overview(docs) {
  // average absolute % error per metric, over each house's latest successful run
  const acc = {};
  docs.forEach(d => {
    const r = [...(d.runs || [])].reverse().find(x => x.diff);
    if (!r) return;
    Object.entries(r.diff).forEach(([k, v]) => { if (v.pct == null) return; (acc[k] ||= []).push(Math.abs(v.pct)); });
  });
  return Object.fromEntries(Object.entries(acc).map(([k, a]) => [k, { houses: a.length, avgErrPct: +(a.reduce((s, x) => s + x, 0) / a.length).toFixed(1) }]));
}

router.get('/', wrap(async (req, res) => {
  const docs = await bench.find({}).sort({ createdAt: 1 });
  res.json({ engine: ENGINE_VERSION, overview: overview(docs), houses: docs.map(d => ({ ...d, runs: (d.runs || []).slice(-5) })) });
}));

router.get('/export', wrap(async (req, res) => {
  const docs = await bench.find({}).sort({ createdAt: 1 });
  res.json({ engine: ENGINE_VERSION, exportedAt: new Date(), overview: overview(docs), houses: docs });
}));

// Everything needed to tune Auto-Measure offline: each house's answer key + Google's raw roof data
router.get('/tuning-data', wrap(async (req, res) => {
  const docs = await bench.find({});
  const parts = [];
  let houses = 0;
  for (const d of docs) {
    const dir = path.join(RAW_DIR, d._id);
    if (!fs.existsSync(dir)) continue;
    houses++;
    for (const f of fs.readdirSync(dir)) parts.push(tarEntry(`rooftrace-tuning/${d._id}/${f}`, fs.readFileSync(path.join(dir, f))));
  }
  if (!houses) return res.status(404).json({ error: 'No tuning data yet. Press Run all first.' });
  parts.push(tarEntry('rooftrace-tuning/export.json', Buffer.from(JSON.stringify({ engine: ENGINE_VERSION, exportedAt: new Date(), houses: docs }))));
  parts.push(Buffer.alloc(1024));
  const gz = zlib.gzipSync(Buffer.concat(parts), { level: 6 });
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Content-Disposition', `attachment; filename="rooftrace-tuning-${stamp}.tar.gz"`);
  res.send(gz);
}));

router.post('/', wrap(async (req, res) => {
  const address = String(req.body.address || '').trim().slice(0, 200);
  const truth = cleanTruth(req.body.truth);
  if (!address) return res.status(400).json({ error: 'Enter the address' });
  if (!truth.surface && !truth.squares) return res.status(400).json({ error: 'Enter at least the roof area or squares' });
  const doc = await bench.insert({ address, truth, source: String(req.body.source || '').slice(0, 120), notes: String(req.body.notes || '').slice(0, 500),
    lat: num(req.body.lat), lng: num(req.body.lng), runs: [], createdAt: new Date() });
  res.json(doc);
}));

router.patch('/:id', wrap(async (req, res) => {
  const set = {};
  if (req.body.address != null) { set.address = String(req.body.address).trim().slice(0, 200); set.lat = null; set.lng = null; set.located = null; }
  if (req.body.truth) set.truth = cleanTruth(req.body.truth);
  if (req.body.notes != null) set.notes = String(req.body.notes).slice(0, 500);
  if (req.body.source != null) set.source = String(req.body.source).slice(0, 120);
  if (num(req.body.lat) != null && num(req.body.lng) != null) { set.lat = num(req.body.lat); set.lng = num(req.body.lng); set.located = { via: 'pin', precision: 'roof' }; }
  await bench.update({ _id: req.params.id }, { $set: set });
  res.json(await bench.findOne({ _id: req.params.id }));
}));

router.delete('/:id', wrap(async (req, res) => { await bench.remove({ _id: req.params.id }); res.json({ ok: true }); }));

router.post('/:id/run', wrap(async (req, res) => {
  const doc = await bench.findOne({ _id: req.params.id });
  if (!doc) return res.status(404).json({ error: 'Not found' });
  res.json(await runOne(doc));
}));

router.post('/run-all', wrap(async (req, res) => {
  const docs = await bench.find({});
  const out = [];
  for (const d of docs) { try { out.push({ id: d._id, run: await runOne(d) }); } catch (e) { out.push({ id: d._id, error: e.message }); } }
  const all = await bench.find({});
  console.log('[accuracy] overview ' + JSON.stringify({ engine: ENGINE_VERSION, ...overview(all) }));
  res.json({ results: out, overview: overview(all) });
}));

// ── answer keys found in First Call's Allstate estimates (EagleView / Xactimate roof summaries) ──
const SEED = [
  { address: '678 Laverton Dr, Frisco, TX 75036', truth: { surface: 5429.02, squares: 54.29, perimeter: 477.51, ridge: 27.01, hip: 393.94 }, source: 'Allstate estimate (EagleView) · claim 0842147282' },
  { address: '1628 Tyler Ter, Mansfield, TX 76063', truth: { surface: 3298.06, squares: 32.98, perimeter: 417.24, ridge: 28.89, hip: 119.73 }, source: 'Allstate estimate · claim 0811608645', notes: 'Main roof 2,836.81 sf + second roof 461.25 sf; totals shown' },
  { address: '2803 Lena St, Fort Worth, TX 76105', truth: { surface: 2599.67, squares: 26.0, perimeter: 308.83, ridge: 13.69, hip: 145.46 }, source: 'Allstate revised estimate · claim 0764283909', notes: 'Main roof 2,025.48 sf + second roof 574.19 sf; totals shown' },
  { address: '1447 Greenbrook Dr, Rockwall, TX 75032', truth: { surface: 2510.37, squares: 25.10, perimeter: 208.65, ridge: 17.13, hip: 171.95 }, source: 'Allstate supplement · claim 0834017287' },
  { address: '1401 College St, Grand Prairie, TX 75050', truth: { surface: 2558.40, squares: 25.58, ridge: 31.71, hip: 155.77 }, source: 'Allstate 2024 estimate · claim 0817046154', notes: 'No perimeter in the estimate' },
  { address: '1511 Daude Ave, Killeen, TX 76549', truth: { surface: 3045.14, squares: 30.45, ridge: 88.38 }, source: 'Allstate initial estimate · claim 0829166479', notes: 'Adjuster sketch: no perimeter or hips listed' },
  { address: "6612 Autumnwood Dr, Frisco, TX 75035", truth: {surface:  3676.37,  squares:  36.76,  perimeter:  354.99,  ridge:  66.6,  hip:  163.29}, source: "Allstate updated estimate · claim 0793261835" },
  { address: "4714 Creekview Ln, Balch Springs, TX 75180", truth: {surface:  1933.49,  squares:  19.33,  perimeter:  190.78,  ridge:  36.3,  hip:  74.75}, source: "Allstate estimate 5-1-2025 · claim 0758626378", notes: "Report has 2 roof blocks (1,840, 1,933); largest shown" },
  { address: "1203 Lady Ln, Duncanville, TX 75116", truth: {surface:  2663.36,  squares:  26.63,  perimeter:  266.78,  ridge:  35.02,  hip:  160.45}, source: "Allstate estimate · claim 0784527152", notes: "Report has 2 roof blocks (2,556, 2,663); largest shown" },
  { address: "323 Fort Edward Dr, Arlington, TX 76002", truth: {surface:  4393.59,  squares:  43.94,  perimeter:  382.98,  ridge:  137.25,  hip:  116.09}, source: "Allstate award estimate · claim 0757387584", notes: "Main roof 3,835.93 sf + 360.79 + 196.87; totals shown" },
  { address: "131 Jefferson Dr, Venus, TX 76084", truth: {surface:  2739.35,  squares:  27.39,  perimeter:  236.04,  ridge:  38.36,  hip:  101.26}, source: "Allstate final draft · claim 0777541004" },
  { address: "407 Johnson Dr, Duncanville, TX 75116", truth: {surface:  2491.79,  squares:  24.92,  perimeter:  288.11}, source: "Allstate final draft · claim 0761054055", notes: "Main roof 2,300.25 sf + 191.54; totals shown" },
  { address: "1736 Circle Creek Dr, Lewisville, TX 75067", truth: {surface:  1842.66,  squares:  18.43,  perimeter:  234.76,  ridge:  32.13,  hip:  105.41}, source: "Allstate estimate · claim 0774310668" },
  { address: "1405 Templecliff Dr, Dallas, TX 75217", truth: {surface:  3275.15,  squares:  32.75,  perimeter:  330.74,  ridge:  41.4,  hip:  115.65}, source: "Allstate estimate · claim 0766309371" },
  { address: "720 Pier St, Aubrey, TX 76227", truth: {surface:  5225.68,  squares:  52.26,  perimeter:  437.86,  ridge:  81.72,  hip:  359.96}, source: "Allstate award estimate · claim 0749577713" },
  { address: "822 Thedford Rd, Seagoville, TX 75159", truth: {surface:  1906.18,  squares:  19.06,  perimeter:  209.74,  ridge:  35.57,  hip:  96.96}, source: "Allstate estimate · claim 0735447476", notes: "Main roof 1,834.03 sf + 72.15; totals shown" },
  { address: "817 Laguna Dr, Garland, TX 75043", truth: {surface:  2634.99,  squares:  26.35,  perimeter:  316.03,  ridge:  79.13}, source: "Allstate final draft · claim 0757834585", notes: "Main roof 1,523.31 sf + 965.57 + 102.16 + 43.95; totals shown" },
];
(async () => {
  for (const s of SEED) {
    if (await bench.findOne({ address: s.address })) continue;
    await bench.insert({ ...s, truth: cleanTruth(s.truth), notes: s.notes || '', lat: null, lng: null, runs: [], createdAt: new Date() });
  }
})().catch(e => console.error('[accuracy] seed', e.message));

module.exports = router;
module.exports.summarize = summarize;
module.exports.compare = compare;
module.exports.tarEntry = tarEntry;
