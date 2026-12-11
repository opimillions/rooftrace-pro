/* RoofTrace Pro — iPhone-style bottom tab bar (phones only, signed-in pages).
   Projects · Measure Roof · Interior · Account. Same place on every screen so
   people can always get back to the main parts of the app with one tap. */
(function () {
  if (window.__rtTabbar) return; window.__rtTabbar = true;
  const PHONE = window.matchMedia('(max-width: 700px)');

  const path = location.pathname;
  const hash = location.hash || '';
  // Interior = inside a room or sketch; Projects = the list and a project's page.
  function activeTab() {
    if (path.startsWith('/tool')) return 'roof';
    if (path.startsWith('/account')) return 'account';
    if (/#\/p\/[^/]+\/(r\/|sketch)/.test(location.hash || '')) return 'interior';
    return 'projects';
  }

  const lastProject = () => { try { return localStorage.getItem('rt_lastProject') || ''; } catch (e) { return ''; } };
  window.rtRememberProject = id => { try { if (id) localStorage.setItem('rt_lastProject', id); } catch (e) {} };

  const tabs = [
    { id: 'projects', label: 'Projects', icon: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>', href: () => '/projects' },
    { id: 'roof', label: 'Measure Roof', icon: '<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v9h13v-9"/><path d="M10 19v-5h4v5"/>', href: () => '/tool' + (lastProject() && path.startsWith('/projects') && /#\/p\//.test(location.hash) ? '?property=' + location.hash.split('/')[2] : '') },
    { id: 'interior', label: 'Interior', icon: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 12h7V4"/><path d="M13 20v-6h7"/>', href: () => (lastProject() ? '/projects#/p/' + lastProject() : '/projects') },
    { id: 'account', label: 'Account', icon: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>', href: () => '/account' },
  ];

  const css = document.createElement('style');
  css.textContent = `
    #rtTabbar { display:none; }
    @media (max-width: 700px) {
      :root { --tabh: calc(52px + env(safe-area-inset-bottom, 0px)); }
      #rtTabbar { display:flex; position:fixed; left:0; right:0; bottom:0; z-index:1000; height:var(--tabh);
        padding-bottom:env(safe-area-inset-bottom, 0px); background:rgba(15,23,42,.97); border-top:1px solid #1e293b;
        -webkit-backdrop-filter:blur(12px); backdrop-filter:blur(12px); }
      #rtTabbar a { flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:3px;
        color:#7c8aa0; text-decoration:none; font:600 10.5px -apple-system,system-ui,Arial,sans-serif; -webkit-tap-highlight-color:transparent; }
      #rtTabbar a svg { width:24px; height:24px; fill:none; stroke:currentColor; stroke-width:1.8; stroke-linecap:round; stroke-linejoin:round; }
      #rtTabbar a.on { color:#f59e0b; }
      body.rt-has-tabbar:not(.rt-tool) { padding-bottom:calc(var(--tabh) + 12px) !important; }
    }`;
  document.head.appendChild(css);

  function render() {
    if (document.getElementById('rtTabbar')) return;
    const on = activeTab();
    const bar = document.createElement('nav');
    bar.id = 'rtTabbar'; bar.setAttribute('aria-label', 'Main');
    bar.innerHTML = tabs.map(t => `<a href="${t.href()}" data-tab="${t.id}" class="${t.id === on ? 'on' : ''}" ${t.id === on ? 'aria-current="page"' : ''}>
      <svg viewBox="0 0 24 24" aria-hidden="true">${t.icon}</svg><span>${t.label}</span></a>`).join('');
    // Save the roof before leaving the roof screen.
    bar.addEventListener('click', async e => {
      const a = e.target.closest('a'); if (!a) return;
      const t = tabs.find(x => x.id === a.dataset.tab); if (t) a.href = t.href();
      if (path.startsWith('/tool') && window.roofSaveNow) {
        e.preventDefault();
        try { await window.roofSaveNow(); } catch (err) {}
        location.href = a.href;
      }
    });
    document.body.appendChild(bar);
    document.body.classList.add('rt-has-tabbar');
    if (path.startsWith('/tool')) document.body.classList.add('rt-tool');
  }
  // Single-page screens (Projects) change the hash: keep the highlight right.
  window.addEventListener('hashchange', () => {
    const m = (location.hash || '').match(/^#\/p\/([^/]+)/); if (m) window.rtRememberProject(m[1]);
    const on = activeTab();
    document.querySelectorAll('#rtTabbar a').forEach(a => { a.classList.toggle('on', a.dataset.tab === on); a.href = tabs.find(t => t.id === a.dataset.tab).href(); });
  });
  const m0 = hash.match(/^#\/p\/([^/]+)/); if (m0) window.rtRememberProject(m0[1]);
  const pid = new URLSearchParams(location.search).get('property'); if (pid) window.rtRememberProject(pid);
  if (document.body) render(); else document.addEventListener('DOMContentLoaded', render);
})();
