/* RoofTrace Pro — Interior: Xactimate underlay export.
   Makes a clean, to-scale PNG of a room (or every room on a floor) for
   Xactimate → Sketch → Options → Import → Import Underlay Image, then
   "Set Scale" on the 10 ft scale bar and trace.
   Loaded by interior.html after its main script (uses esc, ftIn, n1, toast, openModal). */

const XACT_PX_PER_FT = 40;      // drawing scale before fitting
const XACT_MAX_PX = 4000;       // keep files a sane size
const XACT_HELP = `In Xactimate: open the estimate → <b>Sketch</b> → <b>Options</b> → <b>Import</b> → <b>Import Underlay Image</b>, pick this image, then click both ends of the <b>10 ft scale bar</b> and enter 10'. Trace the rooms over it.`;

// One room's shape in feet, shifted so its top-left corner is (0,0).
function xactShape(room) {
  const poly = room.polygon || [];
  if (poly.length < 3) return null;
  const xs = poly.map(p => p[0]), ys = poly.map(p => p[1]);
  const minX = Math.min(...xs), minY = Math.min(...ys);
  const sh = p => [p[0] - minX, p[1] - minY];
  return {
    room,
    poly: poly.map(sh),
    openings: (room.openings || []).map(o => ({ type: o.type, a: sh(o.a), b: sh(o.b) })),
    w: Math.max(...xs) - minX,
    h: Math.max(...ys) - minY,
  };
}

// Lay rooms out left-to-right in rows (all at the same scale), 6 ft apart.
function xactLayout(shapes) {
  const GAP = 6, rowMax = Math.max(40, Math.sqrt(shapes.reduce((s, r) => s + (r.w + GAP) * (r.h + GAP), 0)) * 1.4);
  let x = 0, y = 0, rowH = 0, width = 0;
  shapes.forEach(s => {
    if (x > 0 && x + s.w > rowMax) { x = 0; y += rowH + GAP; rowH = 0; }
    s.ox = x; s.oy = y;
    x += s.w + GAP; rowH = Math.max(rowH, s.h); width = Math.max(width, x - GAP);
  });
  return { width, height: y + rowH };
}

// Area centroid; if that falls outside (L-shapes), use the middle of the widest
// horizontal run through the room instead.
function xactLabelPoint(poly) {
  let A = 0, cx = 0, cy = 0;
  poly.forEach((a, i) => { const b = poly[(i + 1) % poly.length], k = a[0] * b[1] - b[0] * a[1]; A += k; cx += (a[0] + b[0]) * k; cy += (a[1] + b[1]) * k; });
  if (Math.abs(A) > 1e-6) { cx /= 3 * A; cy /= 3 * A; } else { cx = poly[0][0]; cy = poly[0][1]; }
  const inside = (x, y) => { let r = false; poly.forEach((a, i) => { const b = poly[(i + 1) % poly.length];
    if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) r = !r; }); return r; };
  if (inside(cx, cy)) return [cx, cy];
  const ys = poly.map(p => p[1]), y0 = Math.min(...ys), y1 = Math.max(...ys);
  let best = [cx, cy], bestW = 0;
  for (let k = 1; k < 20; k++) {
    const y = y0 + (y1 - y0) * k / 20, xs = [];
    poly.forEach((a, i) => { const b = poly[(i + 1) % poly.length]; if ((a[1] > y) !== (b[1] > y)) xs.push((b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]); });
    xs.sort((m, n) => m - n);
    for (let j = 0; j + 1 < xs.length; j += 2) if (xs[j + 1] - xs[j] > bestW) { bestW = xs[j + 1] - xs[j]; best = [(xs[j] + xs[j + 1]) / 2, y]; }
  }
  return best;
}

function xactSVG(rooms, title) {
  const shapes = rooms.map(xactShape).filter(Boolean);
  if (!shapes.length) return null;
  const { width, height } = xactLayout(shapes);
  const margin = 4.5; // ft around the drawing (room for labels)
  const head = 3.2, foot = 3.2; // ft for the title and the scale bar
  const ftW = width + margin * 2, ftH = height + margin * 2 + head + foot;
  const s = Math.min(XACT_PX_PER_FT, XACT_MAX_PX / Math.max(ftW, ftH));
  const W = Math.round(ftW * s), H = Math.round(ftH * s);
  const fs = Math.max(13, Math.min(22, s * 0.55)); // label font size
  const P = (sh, p) => [((margin + sh.ox + p[0]) * s).toFixed(1), ((margin + head + sh.oy + p[1]) * s).toFixed(1)];

  let body = '';
  shapes.forEach(sh => {
    const pts = sh.poly.map(p => P(sh, p));
    body += `<polygon points="${pts.map(p => p.join(',')).join(' ')}" fill="none" stroke="#000" stroke-width="3" stroke-linejoin="miter"/>`;
    // Doors and windows: a white gap plus a thin marker so they're easy to place in Xactimate.
    sh.openings.forEach(o => {
      const a = P(sh, o.a), b = P(sh, o.b);
      body += `<line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" stroke="#fff" stroke-width="6"/>
        <line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" stroke="${o.type === 'window' ? '#0284c7' : '#d97706'}" stroke-width="2" stroke-dasharray="${o.type === 'window' ? '0' : '6 4'}"/>`;
    });
    // Wall lengths outside each wall.
    let sa = 0; sh.poly.forEach((a, i) => { const b = sh.poly[(i + 1) % sh.poly.length]; sa += a[0] * b[1] - b[0] * a[1]; });
    const out = sa > 0 ? -1 : 1;
    sh.poly.forEach((a, i) => {
      const b = sh.poly[(i + 1) % sh.poly.length];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 0.75) return;
      const dx = (b[0] - a[0]) / len, dy = (b[1] - a[1]) / len;
      const off = 1.1; // ft outside the wall
      const mid = P(sh, [(a[0] + b[0]) / 2 - dy * out * off, (a[1] + b[1]) / 2 + dx * out * off]);
      let ang = Math.atan2(dy, dx) * 180 / Math.PI;
      if (ang >= 89.5) ang -= 180; if (ang < -90.5) ang += 180; // right side up; vertical reads bottom-to-top
      body += `<text x="${mid[0]}" y="${mid[1]}" transform="rotate(${ang.toFixed(1)} ${mid[0]} ${mid[1]})" text-anchor="middle" dominant-baseline="middle" font-size="${fs}" font-weight="700" fill="#000" font-family="Arial">${ftIn(len)}</text>`;
    });
    const c = P(sh, xactLabelPoint(sh.poly));
    body += `<text x="${c[0]}" y="${c[1]}" text-anchor="middle" font-size="${fs * 1.05}" font-weight="800" fill="#000" font-family="Arial">${esc(String(sh.room.name).toUpperCase())}</text>
      <text x="${c[0]}" y="${(+c[1] + fs * 1.2).toFixed(1)}" text-anchor="middle" font-size="${fs * 0.85}" fill="#333" font-family="Arial">${n1(sh.room.metrics?.floorSF)} SF · ${ftIn(sh.room.metrics?.ceilingHeightFt || sh.room.ceilingHeightFt)} ceiling</text>`;
  });

  // 10 ft scale bar with end ticks — click both ends in Xactimate's Set Scale.
  const bx = margin * s, by = (ftH - foot / 2) * s, bl = 10 * s, t = Math.max(10, s * 0.4);
  const bar = `<g stroke="#000" stroke-width="3"><line x1="${bx}" y1="${by}" x2="${bx + bl}" y2="${by}"/>
      <line x1="${bx}" y1="${by - t}" x2="${bx}" y2="${by + t}"/><line x1="${bx + bl}" y1="${by - t}" x2="${bx + bl}" y2="${by + t}"/>
      ${[1,2,3,4,5,6,7,8,9].map(i => `<line x1="${bx + i * s}" y1="${by - t / 2}" x2="${bx + i * s}" y2="${by}" stroke-width="1.5"/>`).join('')}</g>
    <text x="${bx + bl + 14}" y="${by}" dominant-baseline="middle" font-size="${fs}" font-weight="700" font-family="Arial">10 ft scale — set scale on the end ticks</text>`;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    <rect width="${W}" height="${H}" fill="#fff"/>
    <text x="${margin * s}" y="${(head * 0.62) * s}" font-size="${fs * 1.1}" font-weight="800" font-family="Arial">${esc(title)}</text>
    ${body}${bar}</svg>`;
  return { svg, W, H };
}

function xactPNG(drawing) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas'); c.width = drawing.W; c.height = drawing.H;
      c.getContext('2d').drawImage(img, 0, 0);
      c.toBlob(b => b ? resolve(b) : reject(new Error('Could not make the image')), 'image/png');
    };
    img.onerror = () => reject(new Error('Could not draw the plan'));
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(drawing.svg);
  });
}

const xactFileName = s => (String(s).replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 60) || 'plan') + '_Xactimate_underlay.png';

// rooms: one room, or all rooms on a floor. label: shown in the title and file name.
async function xactExport(rooms, label, address) {
  const drawing = xactSVG(rooms, `${address} — ${label}`);
  if (!drawing) return toast('No room shape to export');
  let blob;
  try { blob = await xactPNG(drawing); } catch (e) { return toast(e.message); }
  const name = xactFileName(`${address.split(',')[0]} ${label}`);
  const url = URL.createObjectURL(blob);
  const file = (typeof File === 'function') ? new File([blob], name, { type: 'image/png' }) : null;
  const canShare = file && navigator.canShare && navigator.canShare({ files: [file] });
  openModal(`<h2>&#128208; Xactimate Underlay</h2>
    <img src="${url}" alt="Underlay preview" style="width:100%;background:#fff;border-radius:8px;margin-bottom:12px">
    <p class="note" style="margin-bottom:12px">${XACT_HELP}</p>
    ${rooms.length > 1 ? `<p class="note" style="margin-bottom:12px">Rooms are laid out side by side at the same scale. Drag them into place in Xactimate after tracing.</p>` : ''}
    <div class="btns">
      <button type="button" class="btn gray" data-close>Close</button>
      ${canShare ? `<button type="button" class="btn" id="xactShare">&#128228; Share / Save</button>` : ''}
      <a class="btn${canShare ? ' gray' : ''}" href="${url}" download="${esc(name)}" style="text-align:center;text-decoration:none">&#11015;&#65039; Download PNG</a>
    </div>`, async () => {});
  const sb = document.getElementById('xactShare');
  if (sb) sb.onclick = () => navigator.share({ files: [file], title: name }).catch(() => {});
}

function xactRoom(property, roomId) {
  const r = property.rooms.find(x => x._id === roomId);
  if (r) xactExport([r], r.name, property.address);
}

function xactFloorPicker(property) {
  const floors = [...new Set(property.rooms.filter(r => (r.polygon || []).length >= 3).map(r => r.floor))];
  if (!floors.length) return toast('No rooms to export yet');
  if (floors.length === 1) return xactExport(property.rooms.filter(r => r.floor === floors[0]), floors[0], property.address);
  const bg = openModal(`<h2>&#128208; Xactimate Underlay</h2>
    <p class="note" style="margin-bottom:12px">Pick a floor. You'll get one image with every room on that floor at the same scale.</p>
    <div class="btns" style="flex-direction:column">${floors.map((f, i) => `<button type="button" class="btn" data-xf="${i}">${esc(f)} (${property.rooms.filter(r => r.floor === f).length} rooms)</button>`).join('')}
      <button type="button" class="btn gray" data-close>Cancel</button></div>`, async () => {});
  bg.querySelectorAll('[data-xf]').forEach(b => b.onclick = () => {
    const f = floors[+b.dataset.xf];
    bg.remove();
    xactExport(property.rooms.filter(r => r.floor === f), f, property.address);
  });
}
