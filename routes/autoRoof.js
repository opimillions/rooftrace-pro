/**
 * GET /api/roof/auto?lat=..&lng=..  → one-click roof measurement (Google Solar API)
 */
const express = require('express');
const { requireAuth } = require('../auth');
const { userOps, lookupOps } = require('../db');
const { autoMeasure } = require('../lib/autoRoof');
const { geocode } = require('../lib/geocode');

const router = express.Router();
router.use(requireAuth);

// GET /api/roof/geocode?q=890 Hutcheson Rd Springtown TX → { lat, lng, via, matched }
router.get('/geocode', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 200);
  if (!q) return res.status(400).json({ error: 'Type an address first' });
  try {
    const hit = await geocode(q);
    if (!hit) return res.status(404).json({ error: 'Address not found' });
    res.json(hit);
  } catch (e) { res.status(502).json({ error: 'Address lookup failed' }); }
});

router.get('/auto', async (req, res) => {
  const lat = parseFloat(req.query.lat), lng = parseFloat(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return res.status(400).json({ error: 'Pick a spot on a roof first' });
  }
  // One lookup = one Auto-Measure of a new address. Re-running the same spot within 30 days is free;
  // hand tracing, reports and estimates never count. Admin and Pro accounts are unlimited.
  const u = req.user, unlimited = u.role === 'admin' || u.lookupLimit === -1;
  let repeat = false;
  if (!unlimited) {
    if (u.tier === 'suspended') return res.status(402).json({ error: 'This account is paused. Contact support to turn it back on.', upgrade: true });
    repeat = await lookupOps.recentAuto(u._id, lat, lng);
    if (!repeat && !userOps.canLookup(u)) {
      const inApp = /RoofTraceProApp\//.test(req.get('user-agent') || '');
      return res.status(402).json({ upgrade: true, error: inApp
        ? `You've used your ${u.lookupLimit} Auto-Measures for this month. Your plan is managed in your RoofTrace Pro account. You can still trace roofs by hand.`
        : `You've used your ${u.lookupLimit} free Auto-Measures for this month. Upgrade to Pro ($9.99/mo) for unlimited, or trace this roof by hand.` });
    }
  }
  try {
    const result = await autoMeasure(lat, lng, process.env.GOOGLE_SOLAR_API_KEY);
    if (!unlimited && !repeat && result.facets.length) {
      await userOps.incrementLookups(u._id);
      await lookupOps.createAuto({ userId: u._id, lat, lon: lng, facets: result.facets.length,
        sqft: result.facets.reduce((s, f) => s + (f.slopedSqFt || 0), 0) });
      result.lookups = { used: (u.lookupsThisMonth || 0) + 1, limit: u.lookupLimit };
    } else if (!unlimited) result.lookups = { used: u.lookupsThisMonth || 0, limit: u.lookupLimit, repeat: true };
    console.log(`[auto-measure] ${req.user.email} ${lat.toFixed(5)},${lng.toFixed(5)} → ${result.facets.length} facets${result.outlines ? '' : ' (no outlines)'}`);
    res.json(result);
  } catch (err) {
    console.error('[auto-measure]', err.message, err.google ? JSON.stringify(err.google) : '');
    res.status(err.status && err.status < 600 ? err.status : 500).json({ error: err.message || 'Auto-measure failed' });
  }
});

// POST /api/roof/import-firstmate  { pdfBase64 }  → measurements read from a FirstMate report PDF
const { parseFirstMate } = require('../lib/firstmate');
router.post('/import-firstmate', async (req, res) => {
  try {
    const b64 = String(req.body?.pdfBase64 || '').replace(/^data:[^,]*,/, '');
    if (!b64) return res.status(400).json({ error: 'Choose the FirstMate PDF first' });
    const buf = Buffer.from(b64, 'base64');
    if (buf.slice(0, 5).toString() !== '%PDF-') return res.status(400).json({ error: 'That file is not a PDF' });
    const r = await parseFirstMate(buf);
    console.log(`[import-firstmate] ${req.user.email} ${r.address} → ${r.roofSqft} sq ft, ${r.facets} facets`);
    res.json(r);
  } catch (err) {
    console.error('[import-firstmate]', err.message);
    res.status(err.status || 422).json({ error: err.message || 'Could not read that report' });
  }
});

module.exports = router;
