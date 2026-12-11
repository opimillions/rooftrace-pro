/* RoofTrace Pro iPhone app (App Store build). Loaded on every page; does nothing
 * in a normal browser. Plans are bought on the website only, so the app hides
 * upgrade links (Apple rule 3.1.3). Exposes window.rtNative for LiDAR scanning. */
(function () {
  var inApp = /RoofTraceProApp\//.test(navigator.userAgent || '');
  window.rtNative = {
    inApp: inApp,
    plugin: function () {
      var Cap = window.Capacitor;
      if (!Cap) return null;
      // The live site doesn't bundle @capacitor/core, so isNativePlatform/registerPlugin
      // may be missing even inside the app. Fall back to the raw native bridge.
      var native = (Cap.isNativePlatform && Cap.isNativePlatform()) || typeof Cap.nativePromise === 'function' ||
        !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.bridge);
      if (!native) return null;
      if (Cap.Plugins && Cap.Plugins.RoomScan) return Cap.Plugins.RoomScan;
      if (typeof Cap.nativePromise === 'function') {
        return {
          isSupported: function () { return Cap.nativePromise('RoomScan', 'isSupported', {}); },
          scan: function () { return Cap.nativePromise('RoomScan', 'scan', {}); },
          startMotion: function () { return Cap.nativePromise('RoomScan', 'startMotion', {}); },
          motionSample: function () { return Cap.nativePromise('RoomScan', 'motionSample', {}); },
          stopMotion: function () { return Cap.nativePromise('RoomScan', 'stopMotion', {}); },
          walkSupported: function () { return Cap.nativePromise('RoomScan', 'walkSupported', {}); },
          walkRoom: function () { return Cap.nativePromise('RoomScan', 'walkRoom', {}); },
          clearSavedScan: function () { return Cap.nativePromise('RoomScan', 'clearSavedScan', {}); },
        };
      }
      return (Cap.registerPlugin && Cap.registerPlugin('RoomScan')) || null;
    },
    /** { supported: bool } — LiDAR + RoomPlan available on this iPhone */
    isSupported: async function () {
      var p = this.plugin(); if (!p) return false;
      try { return !!(await p.isSupported()).supported; } catch (e) { return false; }
    },
    /** Rooms are kept on the phone until saved; call after saving (or discarding) them. Older app builds: no-op. */
    clearSavedScan: async function () {
      var p = this.plugin(); if (!p || !p.clearSavedScan) return;
      try { await p.clearSavedScan(); } catch (e) { /* older app build */ }
    },
    /** Opens the full-screen LiDAR scanner. Resolves { scan, counts } or null when cancelled. */
    scan: async function () {
      var p = this.plugin(); if (!p) throw new Error('Room scanning needs the RoofTrace Pro iPhone app.');
      var r = await p.scan();
      return r && r.cancelled ? null : r;
    },
  };
  if (!inApp) return;
  var root = document.documentElement;
  root.classList.add('native-app');
  var css = document.createElement('style');
  css.textContent = 'html.native-app a[href^="/upgrade"],html.native-app a[href^="upgrade"],html.native-app a[href*="#pricing"],html.native-app [data-hide-in-app]{display:none!important}';
  // Pages without their own top bar (sign-in, account, plans): keep content clear of the clock.
  var vp = document.querySelector('meta[name="viewport"]');
  if (vp && !/viewport-fit/.test(vp.content)) vp.content += ', viewport-fit=cover';
  css.textContent += 'html.native-app body:not(:has(.header)):not(:has(.nav)){padding-top:env(safe-area-inset-top,0px)}';
  // App only: Google's tile address isn't licensed for use here; Esri and USGS imagery stay.
  css.textContent += 'html.native-app #imagerySwitcher [data-imagery="google"]{display:none!important}';
  (document.head || root).appendChild(css);

  // The app is free: strip any price or upgrade wording that pages or server
  // messages put on screen (purchases happen only on the website).
  var PRICE = /\s*(starting at|from)?\s*\$\s?\d[\d,]*(\.\d+)?\s*(\/|per)\s*(mo|month|yr|year)\b\)?/gi;
  var UPSELL = /\s*(→\s*)?\b(Upgrade|Subscribe)\b[^.!?\n]*[.!?→]?/g;
  function scrubText(node) {
    var t = node.nodeValue;
    if (!t || (t.indexOf('$') < 0 && !/Upgrade|Subscribe/.test(t))) return;
    var n = t.replace(PRICE, '').replace(UPSELL, '').replace(/\(\s*\)/g, '');
    if (n !== t) node.nodeValue = n;
  }
  function scrub(rootNode) {
    if (!rootNode) return;
    if (rootNode.nodeType === 3) return scrubText(rootNode);
    if (rootNode.nodeType !== 1 || /^(SCRIPT|STYLE|TEXTAREA|INPUT)$/.test(rootNode.nodeName)) return;
    var w = document.createTreeWalker(rootNode, NodeFilter.SHOW_TEXT, null);
    var x; while ((x = w.nextNode())) scrubText(x);
  }
  function start() {
    scrub(document.body);
    new MutationObserver(function (muts) {
      muts.forEach(function (m) {
        if (m.type === 'characterData') scrubText(m.target);
        m.addedNodes && m.addedNodes.forEach(scrub);
      });
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
