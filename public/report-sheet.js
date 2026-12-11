/* RoofTrace Pro — "Report" menu for phones: one labeled button instead of a row
   of unlabeled icons. Opens an iPhone-style action sheet. */
(function () {
  const css = document.createElement('style');
  css.textContent = `
    .rt-sheet-bg { position:fixed; inset:0; z-index:2000; background:rgba(0,0,0,.45); display:flex; align-items:flex-end; justify-content:center; animation:rtFade .15s ease; }
    .rt-sheet { width:100%; max-width:480px; padding:0 10px calc(10px + env(safe-area-inset-bottom, 0px)); animation:rtUp .22s ease; font-family:-apple-system,system-ui,Arial,sans-serif; }
    .rt-sheet .grp { background:#1e293b; border-radius:14px; overflow:hidden; margin-bottom:8px; }
    .rt-sheet .ttl { padding:12px 16px 10px; text-align:center; color:#94a3b8; font-size:13px; border-bottom:1px solid #334155; }
    .rt-sheet button { display:flex; align-items:center; gap:12px; width:100%; background:none; border:none; border-top:1px solid #334155; color:#f1f5f9; padding:15px 18px; font-size:17px; text-align:left; cursor:pointer; }
    .rt-sheet .ttl + button { border-top:none; }
    .rt-sheet button .ic { width:26px; text-align:center; font-size:19px; }
    .rt-sheet button small { display:block; color:#94a3b8; font-size:12.5px; margin-top:2px; }
    .rt-sheet button:active { background:#334155; }
    .rt-sheet .cancel { justify-content:center; font-weight:700; color:#60a5fa; border-top:none; }
    @keyframes rtUp { from { transform:translateY(100%); } to { transform:none; } }
    @keyframes rtFade { from { opacity:0; } to { opacity:1; } }`;
  document.head.appendChild(css);

  function call(name) { const f = window[name]; if (typeof f === 'function') f(); }

  window.openReportSheet = function () {
    const isAdmin = (document.getElementById('btnAdmin') || {}).style?.display !== 'none';
    const items = [
      ['&#128203;', 'Measurement Summary', 'Areas, squares and line totals', 'showSummary'],
      ['&#128176;', 'Estimate', 'Priced from your price list', 'showEstimate'],
      ['&#128209;', 'Roof Report (PDF)', 'Diagram and measurements to send', 'generateRoofReport'],
      ['&#128196;', 'Map Report (PDF)', 'Satellite image with your tracing', 'generatePDF'],
      ['&#128208;', 'Send to Xactimate', 'Underlay image and measurements', 'openRoofXactimate'],
    ];
    if (isAdmin) items.push(['&#128737;&#65039;', 'Admin', 'Users and estimate pricing', '__admin']);
    const bg = document.createElement('div');
    bg.className = 'rt-sheet-bg';
    bg.innerHTML = `<div class="rt-sheet" role="dialog" aria-label="Reports">
      <div class="grp"><div class="ttl">Reports for this roof</div>
        ${items.map((it, i) => `<button data-i="${i}"><span class="ic">${it[0]}</span><span>${it[1]}<small>${it[2]}</small></span></button>`).join('')}
      </div>
      <div class="grp"><button class="cancel">Cancel</button></div>
    </div>`;
    const close = () => bg.remove();
    bg.addEventListener('click', e => {
      if (e.target === bg || e.target.closest('.cancel')) return close();
      const b = e.target.closest('button[data-i]'); if (!b) return;
      const fn = items[+b.dataset.i][3];
      close();
      if (fn === '__admin') location.href = '/admin'; else call(fn);
    });
    document.body.appendChild(bg);
  };
})();
