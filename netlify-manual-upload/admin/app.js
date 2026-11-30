/* Legacy Decap CMS bootstrap. Kept in its own file so the site can use a
   Content-Security-Policy without inline script/event-handler allowances. */

// Decap CMS must wait for Netlify Identity in production, but not in local
// preview (the local server already asked for HTTP Basic credentials).
window.CMS_MANUAL_INIT = true;

// Normalise /admin -> /admin/ so config.yml resolves to /admin/config.yml.
if (location.pathname === '/admin') {
  history.replaceState(null, '', '/admin/' + location.search + location.hash);
}

var isLocalPreview = ['localhost', '127.0.0.1', '::1'].indexOf(location.hostname) !== -1;
window.__identityReady = isLocalPreview;

window.__startCMS = function () {
  if (!window.__identityReady || !window.CMS || !window.CMS.init) {
    setTimeout(window.__startCMS, 50);
    return;
  }
  window.CMS.init();
};

// The CMS script is loaded in the body. Poll for it instead of using an
// inline onload attribute, which a strict CSP would block.
var cmsLoadWatcher = setInterval(function () {
  if (window.CMS && window.CMS.init) {
    clearInterval(cmsLoadWatcher);
    window.__startCMS();
  }
}, 50);

// Local preview is already protected by Basic Auth. Decap still shows its
// own Login screen, so enter the editor automatically on localhost only.
function enterLocalEditor() {
  if (window.__localEditorEntered) return true;
  var candidates = document.querySelectorAll('button, a, [role="button"]');
  for (var i = 0; i < candidates.length; i += 1) {
    var label = (candidates[i].textContent || '').trim().toLowerCase();
    if (label === 'login' || label === 'log in') {
      window.__localEditorEntered = true;
      candidates[i].click();
      return true;
    }
  }
  return false;
}
if (isLocalPreview) {
  var loginAttempts = 0;
  var loginWatcher = window.setInterval(function () {
    loginAttempts += 1;
    if (enterLocalEditor() || loginAttempts > 100) window.clearInterval(loginWatcher);
  }, 150);
}

if (!isLocalPreview) {
  var identityScript = document.createElement('script');
  identityScript.src = 'https://identity.netlify.com/v1/netlify-identity-widget.js';
  identityScript.onload = function () {
    if (window.netlifyIdentity) {
      netlifyIdentity.on('init', function (user) {
        if (!user) netlifyIdentity.open('login');
      });
      netlifyIdentity.on('login', function (user) {
        if (user) netlifyIdentity.close();
      });
      if (netlifyIdentity.currentUser && !netlifyIdentity.currentUser()) {
        netlifyIdentity.open('login');
      }
    }
    window.__identityReady = true;
  };
  identityScript.onerror = function () {
    window.__identityReady = true;
  };
  document.head.appendChild(identityScript);
}
