// Runs before the app: marks the page for the lighter graphics fallbacks in
// styles.scss. Kept out of index.html so the page has no inline scripts.
(function () {
  var ua = navigator.userAgent;
  // Support kill switch: localStorage promptops.linux-perf = off.
  try { if (localStorage.getItem('promptops.linux-perf') === 'off') return; } catch (e) {}
  // WebKitGTK (Linux desktop app): "(X11; Linux x86_64) AppleWebKit" without Chrome.
  // The native side injects the real OS (window.__PROMPTOPS_OS__): the WebKitGTK
  // UA can pose as Safari on macOS, so the UA test alone may not fire.
  var injectedOs = window.__PROMPTOPS_OS__;
  var isGtk = injectedOs
    ? injectedOs === 'linux'
    : /Linux/.test(ua) && /AppleWebKit/.test(ua) && !/Chrome|Chromium|Android/.test(ua);
  if (isGtk) {
    document.documentElement.classList.add('po-webkitgtk');
  }
  // Intel Mac (flag injected by the native side): dual GPU and external
  // monitors can saturate the compositor, so the same fallbacks apply.
  if (window.__PROMPTOPS_INTEL_MAC__ === true) {
    document.documentElement.classList.add('po-lite-gfx');
  }
  // WebKit on macOS (desktop app and Safari): blinks use a curve the GPU can
  // animate on its own, see --po-blink-easing in styles.scss.
  if ((!injectedOs || injectedOs === 'darwin') && /Macintosh/.test(ua) && /AppleWebKit/.test(ua) && !/Chrome|Chromium/.test(ua)) {
    document.documentElement.classList.add('po-webkit-mac');
  }
})();
