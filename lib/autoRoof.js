/**
 * One-click roof measurement from Google's Solar API.
 *
 * 1. buildingInsights  → the building, its roof segments (pitch, facing, true area, plane height)
 * 2. dataLayers        → height map (DSM) + rooftop mask GeoTIFFs at 10 cm
 * 3. Each rooftop pixel is assigned to the roof plane its height fits best
 * 4. Each facet's outline = simplified hull of its pixels
 * 5. Facet edges are classified: shared high edge → ridge/hip, shared low edge → valley,
 *    free low edge → eave, free sloped edge → rake
 *
 * Areas and pitches come straight from Google; lines are derived and meant to be reviewed.
 */
// geotiff is ESM-only underneath: load it on first use so the server can never fail to start over it
let _geotiff;
const loadGeoTiff = () => (_geotiff ||= (global.__GEOTIFF_TEST__ ? Promise.resolve(global.__GEOTIFF_TEST__) : import('geotiff'))); // test hook
const proj4 = require('proj4');

const SOLAR = 'https://solar.googleapis.com/v1';
const M2_TO_SQFT = 10.7639;
const cache = new Map(); // "lat,lng" (5 dp) → result, kept for the life of the process

class AutoRoofError extends Error {
  constructor(message, status = 422) { super(message); this.status = status; }
}

async function getJSON(url) {
  const r = await fetch(url);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = body?.error?.message || `HTTP ${r.status}`;
    const e = new AutoRoofError(msg, r.status === 404 ? 404 : 502);
    e.google = body?.error;
    throw e;
  }
  return body;
}

async function findBuilding(lat, lng, key) {
  let lastErr;
  for (const q of ['HIGH', 'MEDIUM', 'LOW']) {
    try {
      const url = `${SOLAR}/buildingInsights:findClosest?location.latitude=${lat}&location.longitude=${lng}&requiredQuality=${q}&key=${key}`;
      const b = await getJSON(url);
      if (b?.solarPotential?.roofSegmentStats?.length) return b;
    } catch (e) { lastErr = e; if (e.status !== 404) break; }
  }
  if (lastErr && lastErr.status !== 404) throw lastErr;
  throw new AutoRoofError('Google has no 3D roof data for this building yet. Trace it by hand.', 404);
}

async function readTiff(url, key, capture, name) {
  const r = await fetch(url + (url.includes('?') ? '&' : '?') + 'key=' + key);
  if (!r.ok) throw new AutoRoofError(`Could not download roof data (HTTP ${r.status})`, 502);
  const { fromArrayBuffer } = await loadGeoTiff();
  const buf = await r.arrayBuffer();
  if (capture) capture[name] = Buffer.from(buf);   // raw file, for Accuracy Check tuning data
  const tiff = await fromArrayBuffer(buf);
  const img = await tiff.getImage();
  const [band] = await img.readRasters();
  const geo = img.getGeoKeys() || {};
  return {
    data: band, width: img.getWidth(), height: img.getHeight(),
    origin: img.getOrigin(),
    // GeoTIFF rows run north → south; geotiff.js reports the pixel height as positive, so flip it
    res: (([rx, ry]) => [Math.abs(rx), -Math.abs(ry)])(img.getResolution()),
    epsg: geo.ProjectedCSTypeGeoKey || geo.GeographicTypeGeoKey,
  };
}

function utmDef(epsg) {
  if (epsg >= 32601 && epsg <= 32660) return `+proj=utm +zone=${epsg - 32600} +datum=WGS84 +units=m +no_defs`;
  if (epsg >= 32701 && epsg <= 32760) return `+proj=utm +zone=${epsg - 32700} +south +datum=WGS84 +units=m +no_defs`;
  throw new AutoRoofError(`Unexpected map projection (EPSG:${epsg})`, 502);
}

// ── Geometry helpers (projected metres: x = east, y = north) ────────────────
function convexHull(pts) { // (kept for reference / simple footprints)
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  up.pop(); lo.pop();
  return lo.concat(up); // counter-clockwise
}

function distToSeg(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const L2 = dx * dx + dy * dy || 1e-9;
  let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

// Douglas–Peucker on a closed ring
function simplifyRing(ring, tol) {
  if (ring.length <= 4) return ring;
  // split at the two farthest-apart points so the ring becomes two open paths
  let i0 = 0, i1 = 0, best = -1;
  for (let i = 0; i < ring.length; i++) {
    const d = Math.hypot(ring[i][0] - ring[0][0], ring[i][1] - ring[0][1]);
    if (d > best) { best = d; i1 = i; }
  }
  const dp = (pts) => {
    if (pts.length < 3) return pts;
    let idx = 0, dmax = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = distToSeg(pts[i], pts[0], pts[pts.length - 1]);
      if (d > dmax) { dmax = d; idx = i; }
    }
    if (dmax <= tol) return [pts[0], pts[pts.length - 1]];
    const a = dp(pts.slice(0, idx + 1)), b = dp(pts.slice(idx));
    return a.slice(0, -1).concat(b);
  };
  const a = dp(ring.slice(i0, i1 + 1));
  const b = dp(ring.slice(i1).concat([ring[0]]));
  return a.slice(0, -1).concat(b.slice(0, -1));
}

/**
 * Core: label pixels by roof plane, build facet outlines, classify edges.
 * Exported separately so it can be tested without Google.
 */
function measureFromRasters({ dsm, mask, segments, buildingBox }) {
  const W = dsm.width, H = dsm.height;
  const [ox, oy] = dsm.origin, [rx, ry] = dsm.res;          // ry < 0 (north-up)
  const px = Math.abs(rx);
  const toXY = (c, r) => [ox + (c + 0.5) * rx, oy + (r + 0.5) * ry];
  const toCR = (x, y) => [Math.floor((x - ox) / rx), Math.floor((y - oy) / ry)];

  // Mask may be on a different grid: sample it by position
  const maskAt = (x, y) => {
    if (!mask) return true;
    const c = Math.floor((x - mask.origin[0]) / mask.res[0]);
    const r = Math.floor((y - mask.origin[1]) / mask.res[1]);
    if (c < 0 || r < 0 || c >= mask.width || r >= mask.height) return false;
    return mask.data[r * mask.width + c] > 0;
  };

  const segs = segments.map((s, i) => {
    const p = s.pitchDeg * Math.PI / 180, a = s.azimuthDeg * Math.PI / 180;
    return { ...s, i, ux: Math.sin(a), uy: Math.cos(a), slope: Math.tan(p),
      bx0: s.box[0] - 1, by0: s.box[1] - 1, bx1: s.box[2] + 1, by1: s.box[3] + 1 };
  });
  const planeZ = (s, x, y) => s.hc - s.slope * ((x - s.cx) * s.ux + (y - s.cy) * s.uy);

  // Pixel window: building box (+1 m)
  const [c0, r0] = toCR(buildingBox[0] - 1, buildingBox[3] + 1);
  const [c1, r1] = toCR(buildingBox[2] + 1, buildingBox[1] - 1);
  const C0 = Math.max(0, c0), R0 = Math.max(0, r0), C1 = Math.min(W - 1, c1), R1 = Math.min(H - 1, r1);

  const diag = { W, H, origin: [ox, oy], res: [rx, ry], window: [C0, R0, C1, R1], inWindow: 0, masked: 0, labeled: 0, resid: [] };
  let label = new Int16Array(W * H).fill(-1);
  const roofPx = new Uint8Array(W * H);
  for (let r = R0; r <= R1; r++) for (let c = C0; c <= C1; c++) {
    diag.inWindow++;
    const [x, y] = toXY(c, r);
    if (!maskAt(x, y)) continue;
    diag.masked++;
    const z = dsm.data[r * W + c];
    if (!Number.isFinite(z)) continue;
    roofPx[r * W + c] = 1;
    if (diag.resid.length < 4000 && (r + c) % 7 === 0) {
      // closest plane (ignoring the 0.6 m cut-off), to see how far off the fit is
      let m = Infinity; for (const s of segs) { const d = Math.abs(z - planeZ(s, x, y)); if (d < m) m = d; }
      if (Number.isFinite(m)) diag.resid.push(m);
    }
    let best = -1, bestRes = 0.6; // metres: anything farther off a plane is not roof (trees, vents)
    for (const s of segs) {
      if (x < s.bx0 || x > s.bx1 || y < s.by0 || y > s.by1) continue;
      const res = Math.abs(z - planeZ(s, x, y));
      if (res < bestRes) { bestRes = res; best = s.i; }
    }
    label[r * W + c] = best;
    if (best >= 0) diag.labeled++;
  }
  // plane height vs. DSM at each segment's center
  diag.centers = segs.map(s => {
    const [c, r] = toCR(s.cx, s.cy);
    const z = (c >= 0 && r >= 0 && c < W && r < H) ? dsm.data[r * W + c] : null;
    return { plane: +s.hc.toFixed(2), dsm: z == null ? null : +Number(z).toFixed(2), inGrid: z != null, mask: maskAt(s.cx, s.cy) };
  });
  diag.resid.sort((a, b) => a - b);
  const q = k => diag.resid.length ? +diag.resid[Math.floor((diag.resid.length - 1) * k)].toFixed(2) : null;
  diag.residP = { p10: q(0.1), p50: q(0.5), p90: q(0.9) };
  delete diag.resid;

  // Smooth: one 3×3 majority pass (more rounds off sharp hip corners)
  for (let pass = 0; pass < 1; pass++) {
    const out = label.slice();
    for (let r = R0 + 1; r < R1; r++) for (let c = C0 + 1; c < C1; c++) {
      const counts = new Map();
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        const v = label[(r + dr) * W + c + dc];
        counts.set(v, (counts.get(v) || 0) + 1);
      }
      let mv = label[r * W + c], mc = 0;
      for (const [v, n] of counts) if (n > mc) { mc = n; mv = v; }
      if (mc >= 5) out[r * W + c] = mv;
    }
    label = out;
  }

  // Fill roof pixels that didn't fit a plane (vents, AC units, ragged edges) from their neighbours, up to ~1 m in
  for (let pass = 0; pass < Math.round(1 / px); pass++) {
    const out = label.slice(); let changed = 0;
    for (let r = R0 + 1; r < R1; r++) for (let c = C0 + 1; c < C1; c++) {
      const k = r * W + c;
      if (label[k] >= 0 || !roofPx[k]) continue;
      const nb = [label[k - W], label[k + W], label[k - 1], label[k + 1]].filter(v => v >= 0);
      if (!nb.length) continue;
      const cnt = new Map(); nb.forEach(v => cnt.set(v, (cnt.get(v) || 0) + 1));
      out[k] = [...cnt].sort((a, b) => b[1] - a[1])[0][0]; changed++;
    }
    label = out;
    if (!changed) break;
  }

  // Connected pieces of each label
  const findPieces = () => {
    const seen = new Uint8Array(W * H), list = [];
    for (let r = R0; r <= R1; r++) for (let c = C0; c <= C1; c++) {
      const k = r * W + c, v = label[k];
      if (v < 0 || seen[k]) continue;
      const cells = [], stack = [k]; seen[k] = 1;
      while (stack.length) {
        const q = stack.pop(); cells.push(q);
        const qr = Math.floor(q / W), qc = q % W;
        for (const [nr, nc] of [[qr - 1, qc], [qr + 1, qc], [qr, qc - 1], [qr, qc + 1]]) {
          if (nr < R0 || nr > R1 || nc < C0 || nc > C1) continue;
          const nk = nr * W + nc;
          if (!seen[nk] && label[nk] === v) { seen[nk] = 1; stack.push(nk); }
        }
      }
      list.push({ v, cells });
    }
    return list;
  };
  // Which label touches a set of cells the most (other than its own)
  const bestNeighbour = (cells, own) => {
    const cnt = new Map();
    for (const k of cells) for (const nk of [k - W, k + W, k - 1, k + 1]) {
      const v = label[nk];
      if (v >= 0 && v !== own) cnt.set(v, (cnt.get(v) || 0) + 1);
    }
    let best = -1, n = 0;
    for (const [v, c] of cnt) if (c > n) { n = c; best = v; }
    return best;
  };

  // Small scraps and stray pieces join the facet they sit in instead of becoming their own letter
  const minCells = Math.round(15 / (px * px));     // facets under ~15 m² (≈160 sf) get absorbed
  const sliverCells = Math.round(35 / (px * px));  // …and thin slivers under ~35 m² (≈375 sf)
  // Average width of a piece: 2 × area ÷ edge length. A strip 1 m wide comes out ≈1 m;
  // a real small facet (a 7 m × 4 m gable end) comes out ≈1.6 m or more.
  const widthM = cells => {
    const own = new Set(cells); let edge = 0;
    for (const k of cells) for (const nk of [k - W, k + W, k - 1, k + 1]) if (!own.has(nk)) edge++;
    return edge ? (2 * cells.length / edge) * px : Infinity;
  };
  const isSliver = p => p.cells.length < sliverCells && widthM(p.cells) < 1.3;
  diag.absorbed = 0; diag.slivers = 0;
  for (let round = 0; round < 3; round++) {
    const pieces = findPieces();
    const main = new Map();
    for (const p of pieces) if (!main.has(p.v) || main.get(p.v).cells.length < p.cells.length) main.set(p.v, p);
    const orphans = pieces.filter(p => {
      if (main.get(p.v) !== p || p.cells.length < minCells) return true;
      if (isSliver(p)) { diag.slivers++; return true; }
      return false;
    }).sort((a, b) => a.cells.length - b.cells.length);
    if (!orphans.length) break;
    let moved = 0;
    for (const p of orphans) {
      const to = bestNeighbour(p.cells, p.v);
      if (to >= 0) { p.cells.forEach(k => { label[k] = to; }); moved++; if (main.get(p.v) === p) diag.absorbed++; }
      else if (p.cells.length < minCells) p.cells.forEach(k => { label[k] = -1; });
    }
    if (!moved) break;
  }

  // Neighbouring pieces that are really one plane (same pitch and facing, or both nearly flat) become one facet
  {
    const contact = new Map();
    for (let r = R0; r < R1; r++) for (let c = C0; c < C1; c++) {
      const k = r * W + c, a = label[k];
      if (a < 0) continue;
      for (const b of [label[k + 1], label[k + W]]) {
        if (b < 0 || b === a) continue;
        const key = a < b ? a + ',' + b : b + ',' + a;
        contact.set(key, (contact.get(key) || 0) + 1);
      }
    }
    const size = new Map();
    for (let r = R0; r <= R1; r++) for (let c = C0; c <= C1; c++) { const v = label[r * W + c]; if (v >= 0) size.set(v, (size.get(v) || 0) + 1); }
    const root = new Map(); const find = v => { while (root.has(v)) v = root.get(v); return v; };
    const azDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
    [...contact].sort((x, y) => y[1] - x[1]).forEach(([key, n]) => {
      if (n * px < 1) return;                                  // must share at least ~1 m of edge
      let [a, b] = key.split(',').map(Number); a = find(a); b = find(b);
      if (a === b) return;
      const A = segs[a], B = segs[b];
      const same = (A.pitchDeg < 4 && B.pitchDeg < 4) ||
        (Math.abs(A.pitchDeg - B.pitchDeg) < 5 && azDiff(A.azimuthDeg, B.azimuthDeg) < 25);
      if (!same) return;
      const [big, small] = (size.get(a) || 0) >= (size.get(b) || 0) ? [a, b] : [b, a];
      root.set(small, big); size.set(big, (size.get(big) || 0) + (size.get(small) || 0));
    });
    diag.coplanarMerged = root.size;
    if (root.size) for (let r = R0; r <= R1; r++) for (let c = C0; c <= C1; c++) { const k = r * W + c; if (label[k] >= 0) label[k] = find(label[k]); }
  }

  // Each plane keeps its largest connected piece
  const facetCells = new Map();
  for (const p of findPieces()) {
    if (!facetCells.has(p.v) || facetCells.get(p.v).length < p.cells.length) facetCells.set(p.v, p.cells);
  }
  for (const [v, cells] of [...facetCells]) if (cells.length < minCells / 4) facetCells.delete(v);

  const labelAt = (x, y) => {
    const [c, r] = toCR(x, y);
    if (c < 0 || r < 0 || c >= W || r >= H) return -1;
    return label[r * W + c];
  };

  // Facet outlines: trace each region's pixel border, then straighten it
  const facets = [];
  for (const [v, cells] of facetCells) {
    const inR = (c, r) => c >= 0 && r >= 0 && c < W && r < H && label[r * W + c] === v;
    // Directed border edges (corner grid coords), region kept on one consistent side
    const out = new Map(); // "i,j" → [[i,j], ...]
    const add = (i0, j0, i1, j1) => {
      const k = i0 + ',' + j0;
      if (!out.has(k)) out.set(k, []);
      out.get(k).push([i1, j1]);
    };
    for (const k of cells) {
      const r = Math.floor(k / W), c = k % W;
      if (!inR(c, r - 1)) add(c + 1, r, c, r);
      if (!inR(c - 1, r)) add(c, r, c, r + 1);
      if (!inR(c, r + 1)) add(c, r + 1, c + 1, r + 1);
      if (!inR(c + 1, r)) add(c + 1, r + 1, c + 1, r);
    }
    // Chain edges into loops; keep the longest (outer border)
    let bestLoop = null;
    for (const [startKey] of out) {
      while (out.get(startKey)?.length) {
        const loop = [];
        let [i, j] = startKey.split(',').map(Number);
        const sk = startKey;
        let guard = 0;
        do {
          loop.push([i, j]);
          const nexts = out.get(i + ',' + j);
          if (!nexts || !nexts.length) break;
          [i, j] = nexts.pop();
        } while ((i + ',' + j) !== sk && ++guard < 200000);
        if (!bestLoop || loop.length > bestLoop.length) bestLoop = loop;
      }
    }
    if (!bestLoop || bestLoop.length < 4) continue;
    let ring = bestLoop.map(([i, j]) => [ox + i * rx, oy + j * ry]);
    ring = simplifyRing(ring, Math.max(0.45, px * 4.5));
    if (ring.length < 3) continue;
    const flatM2 = cells.length * px * px;
    facets.push({ seg: segs[v], ring, flatM2, slopedM2: flatM2 / Math.cos(segs[v].pitchDeg * Math.PI / 180) });
  }
  // Square the outlines up to the building's main directions and take out stair-steps
  const theta = dominantAngle(facets.map(f => f.ring));
  diag.mainAngle = +theta.toFixed(1);
  facets.forEach(f => {
    const st = straightenRuns(f.ring, theta);
    const sq = squareRing(st.length >= 3 ? st : f.ring, theta);
    if (sq.length >= 3) f.ring = sq;
  });

  // Edge classification
  const lines = { ridge: [], hip: [], valley: [], eaves: [], rake: [] };
  for (const f of facets) {
    const s = f.seg, n = f.ring.length;
    let area2 = 0;
    for (let k = 0; k < n; k++) { const p = f.ring[k], q = f.ring[(k + 1) % n]; area2 += p[0] * q[1] - q[0] * p[1]; }
    const ccw = area2 > 0;
    for (let k = 0; k < n; k++) {
      const a = f.ring[k], b = f.ring[(k + 1) % n];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 0.6) continue;
      const dx = (b[0] - a[0]) / len, dy = (b[1] - a[1]) / len;
      const nx = ccw ? dy : -dy, ny = ccw ? -dx : dx;           // outward normal

      // What is across this edge? Check a few spots along it, 0.3–1.2 m out
      const votes = new Map();
      for (const t of [0.2, 0.4, 0.6, 0.8]) {
        const sx = a[0] + (b[0] - a[0]) * t, sy = a[1] + (b[1] - a[1]) * t;
        let found = -1;
        for (const d of [0.3, 0.6, 0.9, 1.2]) {
          const v = labelAt(sx + nx * d, sy + ny * d);
          if (v >= 0 && v !== s.i) { found = v; break; }
        }
        votes.set(found, (votes.get(found) || 0) + 1);
      }
      let other = -1, best = 0;
      for (const [v, c] of votes) if (c > best) { best = c; other = v; }

      const along = Math.abs(dx * s.ux + dy * s.uy);   // 0 = level edge, 1 = runs straight down the slope
      const nS = nx * s.ux + ny * s.uy;                // > 0: this edge is on the facet's low side
      // True (sloped) length: add the height change along the plane
      const dz = planeZ(s, a[0], a[1]) - planeZ(s, b[0], b[1]);
      const seg = { pts: [a, b], ft: Math.hypot(len, dz) * 3.28084 };

      if (other < 0) {
        if (len < 1.2) continue;   // corner scraps: real eaves/rakes are longer than ~4 ft
        if (along < 0.45) { if (nS > 0) lines.eaves.push(seg); }  // level high edge, nothing beyond = wall: skip
        else lines.rake.push(seg);
        continue;
      }
      if (other < s.i) continue; // shared edge: emit once
      if (len < 1.0) continue;   // junction scraps
      const o = segs[other];
      const nO = nx * o.ux + ny * o.uy;               // < 0: the other facet drops away from this edge
      const alongO = Math.abs(dx * o.ux + dy * o.uy);
      if (nS < -0.1 && nO > 0.1) {
        (along < 0.3 && alongO < 0.3 ? lines.ridge : lines.hip).push(seg);   // both fall away: high edge
      } else if (nS > 0.1 && nO < -0.1) {
        lines.valley.push(seg);                                             // both rise away: low edge
      } else if (nS > 0.1 && along < 0.45) {
        lines.eaves.push(seg);                                              // this plane steps down onto the other
      }
    }
  }
  cleanLines(lines);
  diag.facets = facets.length;
  return { facets, lines, diag };
}

// ── Outline squaring ────────────────────────────────────────────────────────
// Main wall direction (0–90°) of the building, from all outline edges weighted by length
function dominantAngle(rings) {
  const hist = new Float64Array(90);
  for (const ring of rings) for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length];
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const a = ((Math.atan2(q[1] - p[1], q[0] - p[0]) * 180 / Math.PI) % 90 + 90) % 90;
    hist[Math.floor(a) % 90] += len;
  }
  let best = 0, bv = -1;
  for (let i = 0; i < 90; i++) {
    let v = 0; for (let d = -3; d <= 3; d++) v += hist[(i + d + 90) % 90] * (4 - Math.abs(d));
    if (v > bv) { bv = v; best = i; }
  }
  return best + 0.5;
}
// Replace ragged stretches that run along a main direction (an eave or wall line) with one straight chord
function straightenRuns(ring, theta, band = 0.8, angTol = 12, minLen = 2) {
  const n = ring.length;
  if (n < 5) return ring;
  // start at a real corner: the point farthest from the middle
  const mx = ring.reduce((s, p) => s + p[0], 0) / n, my = ring.reduce((s, p) => s + p[1], 0) / n;
  let s0 = 0, far = -1;
  ring.forEach((p, i) => { const d = Math.hypot(p[0] - mx, p[1] - my); if (d > far) { far = d; s0 = i; } });
  const R = ring.slice(s0).concat(ring.slice(0, s0)); R.push(R[0]);
  const onAxis = (p, q) => {
    const a = Math.atan2(q[1] - p[1], q[0] - p[0]) * 180 / Math.PI;
    return Math.abs((((a - theta) % 90) + 135) % 90 - 45) < angTol;
  };
  const out = [R[0]];
  let i = 0;
  while (i < R.length - 1) {
    let best = i + 1;
    for (let j = i + 2; j < R.length; j++) {
      const a = R[i], b = R[j], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (L < minLen || !onAxis(a, b)) continue;
      let ok = true;
      for (let k = i + 1; k < j && ok; k++) if (distToSeg(R[k], a, b) > band) ok = false;
      if (ok) best = j; else if (j > best + 6) break;
    }
    out.push(R[best]); i = best;
  }
  out.pop();                       // last point is the start again
  return out;
}
// Snap edges within 15° of the main directions, merge runs, remove short notches, rebuild corners
function squareRing(ring, theta, tolDeg = 15, notch = 1.5) {
  const n = ring.length;
  let E = ring.map((p, i) => {
    const q = ring[(i + 1) % n], len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const a = Math.atan2(q[1] - p[1], q[0] - p[0]) * 180 / Math.PI;
    const d = (((a - theta) % 90) + 135) % 90 - 45;           // signed gap to the nearest main direction
    const snapped = Math.abs(d) < tolDeg;
    return { p, q, len, dir: snapped ? a - d : a, snapped, mx: (p[0] + q[0]) / 2, my: (p[1] + q[1]) / 2 };
  }).filter(e => e.len > 1e-6);
  const par = (a, b) => { const d = Math.abs(a.dir - b.dir) % 180; return Math.min(d, 180 - d) < 1; };
  const join = (a, b, mid) => {                                 // one line along a's direction through the weighted middle
    const items = mid ? [a, mid, b] : [a, b];
    const L = items.reduce((s, e) => s + e.len, 0);
    return { p: a.p, q: b.q, len: L, dir: a.dir, snapped: true,
      mx: items.reduce((s, e) => s + e.mx * e.len, 0) / L, my: items.reduce((s, e) => s + e.my * e.len, 0) / L };
  };
  let changed = true, guard = 0;
  while (changed && E.length > 3 && guard++ < 500) {
    changed = false;
    for (let i = 0; i < E.length && E.length > 3; i++) {
      const a = E[i], b = E[(i + 1) % E.length];
      if (a.snapped && b.snapped && par(a, b)) {                // two pieces of the same wall
        E.splice(i, 1, join(a, b)); E.splice((i + 1) % (E.length), 1); changed = true; break;
      }
      const c = E[(i + 2) % E.length];
      if (E.length > 4 && b.len < notch && a.snapped && c.snapped && par(a, c)) { // small step between two parallel runs
        const m = { ...b, len: b.len * 0.01 };
        const j = join(a, c, m);
        const idx = [i, (i + 1) % E.length, (i + 2) % E.length].sort((x, y) => y - x);
        idx.forEach(k => E.splice(k, 1));
        E.splice(Math.min(i, E.length), 0, j); changed = true; break;
      }
    }
  }
  const out = [];
  for (let i = 0; i < E.length; i++) {
    const A = E[(i - 1 + E.length) % E.length], B = E[i];
    const ta = A.dir * Math.PI / 180, tb = B.dir * Math.PI / 180;
    const ax = Math.cos(ta), ay = Math.sin(ta), bx = Math.cos(tb), by = Math.sin(tb);
    const den = ax * by - ay * bx;
    let pt = B.p;
    if (Math.abs(den) > 0.1) {
      const t = ((B.mx - A.mx) * by - (B.my - A.my) * bx) / den;
      const cand = [A.mx + ax * t, A.my + ay * t];
      if (Math.hypot(cand[0] - B.p[0], cand[1] - B.p[1]) < (A.snapped && B.snapped ? 3 : 0.6)) pt = cand;   // diagonal corners (hips, valleys) stay put
    }
    out.push(pt);
  }
  return out.filter((p, i) => { const q = out[(i + 1) % out.length]; return Math.hypot(q[0] - p[0], q[1] - p[1]) > 0.05; });
}

// ── Line cleanup: snap shared corners, join pieces that continue each other ──
function cleanLines(lines, snapTol = 0.6, angTol = 14 * Math.PI / 180) {
  const all = [];
  for (const k of Object.keys(lines)) lines[k].forEach(l => all.push(l));
  // 1) snap endpoints that are within snapTol of each other to their average
  const pts = [];
  all.forEach(l => l.pts.forEach(p => pts.push(p)));
  const used = new Array(pts.length).fill(false);
  for (let i = 0; i < pts.length; i++) {
    if (used[i]) continue;
    const grp = [i];
    for (let j = i + 1; j < pts.length; j++) {
      if (!used[j] && Math.hypot(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1]) < snapTol) grp.push(j);
    }
    if (grp.length > 1) {
      const ax = grp.reduce((s, g) => s + pts[g][0], 0) / grp.length, ay = grp.reduce((s, g) => s + pts[g][1], 0) / grp.length;
      grp.forEach(g => { pts[g][0] = ax; pts[g][1] = ay; used[g] = true; });
    }
  }
  // 2) per type, join lines that share an endpoint and run in (almost) the same direction
  const dirOf = l => Math.atan2(l.pts[1][1] - l.pts[0][1], l.pts[1][0] - l.pts[0][0]);
  const same = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-6;
  for (const k of Object.keys(lines)) {
    let list = lines[k], merged = true;
    while (merged) {
      merged = false;
      outer: for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        let d = Math.abs(dirOf(a) - dirOf(b)) % Math.PI;
        if (d > Math.PI / 2) d = Math.PI - d;
        if (d > angTol) continue;
        let joined = null;
        if (same(a.pts[1], b.pts[0])) joined = [a.pts[0], b.pts[1]];
        else if (same(a.pts[0], b.pts[1])) joined = [b.pts[0], a.pts[1]];
        else if (same(a.pts[0], b.pts[0])) joined = [a.pts[1], b.pts[1]];
        else if (same(a.pts[1], b.pts[1])) joined = [a.pts[0], b.pts[0]];
        if (!joined) continue;
        list.splice(j, 1);
        list[i] = { pts: joined, ft: a.ft + b.ft };
        merged = true;
        break outer;
      }
    }
    // 3) drop leftovers too short to be real roof lines (< ~4 ft)
    lines[k] = list.filter(l => l.ft >= 4);
  }
}

// ── Public entry point ──────────────────────────────────────────────────────
// opts.capture: an object that receives Google's raw answers (building JSON, data-layer JSON,
// height map and roof mask files) so Accuracy Check can save them for offline tuning.
async function autoMeasure(lat, lng, key, opts = {}) {
  if (!key) throw new AutoRoofError('Auto-measure is not set up (missing Google Solar API key)', 503);
  const ck = `${(+lat).toFixed(5)},${(+lng).toFixed(5)}`;
  const cap = opts.capture || null;
  if (!cap && cache.has(ck)) return cache.get(ck);

  const b = await findBuilding(lat, lng, key);
  if (cap) { cap.lat = lat; cap.lng = lng; cap.buildingInsights = b; }
  const sp = b.solarPotential;
  const rawSegs = (sp.roofSegmentStats || []).filter(s => (s.stats?.areaMeters2 || 0) >= 2);

  const result = {
    source: 'Google Solar API',
    imageryQuality: b.imageryQuality,
    imageryDate: b.imageryDate,
    center: b.center,
    facets: rawSegs.map(s => ({
      pitchDeg: s.pitchDegrees || 0,
      azimuthDeg: s.azimuthDegrees || 0,
      slopedSqFt: (s.stats.areaMeters2 || 0) * M2_TO_SQFT,
      flatSqFt: (s.stats.groundAreaMeters2 || 0) * M2_TO_SQFT,
      box: [[s.boundingBox.sw.latitude, s.boundingBox.sw.longitude], [s.boundingBox.ne.latitude, s.boundingBox.ne.longitude]],
      polygon: null,
    })),
    lines: { ridge: [], hip: [], valley: [], eaves: [], rake: [] },
    outlines: false,
  };

  try {
    const bb = b.boundingBox;
    const dLat = (bb.ne.latitude - bb.sw.latitude) * 111320;
    const dLng = (bb.ne.longitude - bb.sw.longitude) * 111320 * Math.cos(lat * Math.PI / 180);
    const radius = Math.min(100, Math.max(15, Math.ceil(Math.hypot(dLat, dLng) / 2 + 5)));
    const cLat = b.center.latitude, cLng = b.center.longitude;
    const dl = await getJSON(`${SOLAR}/dataLayers:get?location.latitude=${cLat}&location.longitude=${cLng}` +
      `&radiusMeters=${radius}&view=IMAGERY_LAYERS&requiredQuality=${b.imageryQuality || 'MEDIUM'}&pixelSizeMeters=0.1&key=${key}`);
    if (!dl.dsmUrl) throw new Error('no height map');
    if (cap) {
      cap.dataLayers = { radius, imageryQuality: dl.imageryQuality, imageryDate: dl.imageryDate };
      if (dl.rgbUrl) {   // the photo, so a wrong building is easy to spot
        try { const r = await fetch(dl.rgbUrl + '&key=' + key); if (r.ok) cap.rgb = Buffer.from(await r.arrayBuffer()); } catch (e) {}
      }
    }
    const [dsm, mask] = await Promise.all([readTiff(dl.dsmUrl, key, cap, 'dsm'), dl.maskUrl ? readTiff(dl.maskUrl, key, cap, 'mask') : null]);

    const def = utmDef(dsm.epsg);
    const fwd = ([la, ln]) => proj4('WGS84', def, [ln, la]);
    const inv = ([x, y]) => { const [ln, la] = proj4(def, 'WGS84', [x, y]); return [+la.toFixed(7), +ln.toFixed(7)]; };

    const segments = rawSegs.map(s => {
      const [cx, cy] = fwd([s.center.latitude, s.center.longitude]);
      const [x0, y0] = fwd([s.boundingBox.sw.latitude, s.boundingBox.sw.longitude]);
      const [x1, y1] = fwd([s.boundingBox.ne.latitude, s.boundingBox.ne.longitude]);
      return { pitchDeg: s.pitchDegrees || 0, azimuthDeg: s.azimuthDegrees || 0, cx, cy,
        hc: s.planeHeightAtCenterMeters, box: [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)] };
    });
    const [bx0, by0] = fwd([bb.sw.latitude, bb.sw.longitude]);
    const [bx1, by1] = fwd([bb.ne.latitude, bb.ne.longitude]);

    const geo = measureFromRasters({ dsm, mask, segments, buildingBox: [bx0, by0, bx1, by1] });
    console.log('[auto-measure] diag', JSON.stringify({ epsg: dsm.epsg, mask: mask ? [mask.width, mask.height, mask.res] : null,
      bbox: [bx0, by0, bx1, by1].map(v => +v.toFixed(1)), seg0: segments[0] && { cx: +segments[0].cx.toFixed(1), cy: +segments[0].cy.toFixed(1), box: segments[0].box.map(v => +v.toFixed(1)) },
      ...geo.diag }));
    if (!geo.facets.length) throw new Error('no facet outlines matched the height map');
    // Use the cleaned-up facets: small scraps are folded into their neighbours and split planes joined,
    // and area comes from the measured outline (Google's per-piece areas overlap and run high on big roofs)
    result.googleSegments = rawSegs.length;
    result.facets = geo.facets.map(f => {
      const poly = f.ring.map(inv);
      const lats = poly.map(p => p[0]), lngs = poly.map(p => p[1]);
      return { pitchDeg: f.seg.pitchDeg, azimuthDeg: f.seg.azimuthDeg,
        flatSqFt: f.flatM2 * M2_TO_SQFT, slopedSqFt: f.slopedM2 * M2_TO_SQFT,
        box: [[Math.min(...lats), Math.min(...lngs)], [Math.max(...lats), Math.max(...lngs)]], polygon: poly };
    }).sort((a, b) => b.slopedSqFt - a.slopedSqFt);
    for (const k of Object.keys(result.lines)) {
      result.lines[k] = geo.lines[k].map(l => ({ path: l.pts.map(inv), ft: +l.ft.toFixed(1) }));
    }
    result.outlines = geo.facets.length > 0;
  } catch (err) {
    console.error('[auto-measure] outlines unavailable:', err.message);
    result.outlineError = err.message;
  }

  cache.set(ck, result);
  return result;
}

// Bump when the measuring logic changes, so Accuracy Check runs can be compared engine to engine.
const ENGINE_VERSION = '2026.12.16-a';

module.exports = { autoMeasure, measureFromRasters, AutoRoofError, ENGINE_VERSION };
