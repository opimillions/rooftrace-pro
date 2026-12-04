/**
 * GET /api/roof/auto?lat=..&lng=..  → one-click roof measurement (Google Solar API)
 */
const express = require('express');
const { requireAuth } = require('../auth');
const { autoMeasure } = require('../lib/autoRoof');

const router = express.Router();
router.use(requireAuth);

router.get('/auto', async (req, res) => {
  const lat = parseFloat(req.query.lat), lng = parseFloat(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return res.status(400).json({ error: 'Pick a spot on a roof first' });
  }
  try {
    const result = await autoMeasure(lat, lng, process.env.GOOGLE_SOLAR_API_KEY);
    console.log(`[auto-measure] ${req.user.email} ${lat.toFixed(5)},${lng.toFixed(5)} → ${result.facets.length} facets${result.outlines ? '' : ' (no outlines)'}`);
    res.json(result);
  } catch (err) {
    console.error('[auto-measure]', err.message, err.google ? JSON.stringify(err.google) : '');
    res.status(err.status && err.status < 600 ? err.status : 500).json({ error: err.message || 'Auto-measure failed' });
  }
});

module.exports = router;
