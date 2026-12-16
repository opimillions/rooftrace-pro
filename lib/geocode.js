/**
 * Address → lat/lng on the server. The US Census geocoder blocks calls straight from a web page
 * (no CORS headers), so the map page asks the server, which tries in order:
 *   1. Google Geocoding (rooftop-accurate) when the Geocoding API is enabled on the key
 *   2. US Census (street-accurate, free, good on rural Texas addresses)
 *   3. OpenStreetMap Nominatim
 */
const UA = 'RoofTracePro/1.0 (rooftracepro.thepublicadjustertx.com)';

async function getJSON(url, headers) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try { const r = await fetch(url, { headers, signal: ctl.signal }); return r.ok ? await r.json() : null; }
  catch (e) { return null; }
  finally { clearTimeout(t); }
}

async function viaGoogle(address) {
  const key = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_SOLAR_API_KEY;
  if (!key) return null;
  const j = await getJSON(`https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&components=country:US&key=${key}`);
  const g = j && j.results && j.results[0];
  if (!g) {
    if (j && j.status && j.status !== 'ZERO_RESULTS') console.log('[geocode] google:', j.status, j.error_message || '');
    return null;
  }
  return { lat: g.geometry.location.lat, lng: g.geometry.location.lng, via: 'google', precision: g.geometry.location_type, matched: g.formatted_address };
}

async function viaCensus(address) {
  const j = await getJSON(`https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=${encodeURIComponent(address)}&benchmark=Public_AR_Current&format=json`);
  const m = j && j.result && j.result.addressMatches && j.result.addressMatches[0];
  return m ? { lat: m.coordinates.y, lng: m.coordinates.x, via: 'census', precision: 'street', matched: m.matchedAddress } : null;
}

async function viaNominatim(address) {
  const j = await getJSON(`https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=us&limit=1&q=${encodeURIComponent(address)}`, { 'User-Agent': UA, 'Accept-Language': 'en-US' });
  const d = j && j[0];
  return d ? { lat: +d.lat, lng: +d.lon, via: 'openstreetmap', precision: 'approximate', matched: d.display_name } : null;
}

async function geocode(address) {
  address = String(address || '').trim();
  if (!address) return null;
  return (await viaGoogle(address)) || (await viaCensus(address)) || (await viaNominatim(address));
}

module.exports = { geocode };
